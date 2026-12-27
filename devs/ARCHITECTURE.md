# System architecture

**Version**: 9.1.1
**Status**: Active
**Audience**: Developers, Systems Architects, Maintainers

---

## 1. High-level system overview

Vault Intelligence is an Obsidian plugin that transforms a static markdown vault into an active knowledge base using local and cloud-based AI. It is designed as a _Hybrid System_ that bridges local privacy (Web Workers, Orama) with cloud capability (Gemini).

### System context diagram (C4 level 1)

```mermaid
C4Context
    title System Context Diagram for Vault Intelligence

    Person(user, "Obsidian User", "Author and Guardian of the Vault")
    System(obsidian, "Obsidian App", "Host Application (Electron)")
    System_Boundary(plugin_boundary, "Vault Intelligence Plugin") {
        System(plugin, "Plugin Core", "Orchestrator")
        System(worker, "Web Worker", "Vector Store, Graph and Indexing")

        System(gardener, "Gardener Agent", "Proactive Maintenance")
        System(ontology, "Ontology Service", "Knowledge Model")
        System(mcp, "MCP Client Manager", "Dynamic Tool Delegation")
    }

    System_Ext(gemini, "AI Provider (Google Gemini)", "LLM Reasoning, Code Execution, Web Grounding")
    System_Ext(local_ai, "Local AI (Ollama)", "Local Reasoning and Embeddings")
    System_Ext(huggingface, "Hugging Face", "Model Downloads (CDN)")
    System_Ext(mcp_servers, "MCP Servers", "External Tools (stdio / sse / streamable_http)")
    System_Ext(cdn, "jsDelivr", "WASM Runtime Assets")

    Rel(user, obsidian, "Writes notes in")
    Rel(obsidian, plugin, "Loads & Execs")
    Rel(plugin, worker, "Offloads heavy tasks to", "Comlink/MessageChannel")

    Rel(plugin, gardener, "Manages vault hygiene via")
    Rel(gardener, ontology, "Consults knowledge model")
    
    Rel(plugin, gemini, "Sends prompts/context to", "HTTPS/REST (via Provider Abstraction)")
    Rel(plugin, local_ai, "Sends prompts/context to", "HTTP/REST (via Provider Abstraction)")
    Rel(plugin, huggingface, "Downloads ONNX models from", "HTTPS")
    Rel(mcp, mcp_servers, "Negotiates extensions via", "stdio / sse / streamable_http")
    Rel(worker, cdn, "Fetches WASM binaries from", "HTTPS")

    UpdateLayoutConfig($c4ShapeInRow="3", $c4BoundaryInRow="1")
```

### Core responsibilities

-   Indexing and retrieval: Converting markdown notes into vector embeddings and maintaining a searchable index.
-   Semantic search: Finding relevant notes based on meaning, not just keywords.
-   Agentic reasoning: An AI agent that uses tools (Search, Code, Read) to answer user questions using vault data. Supports multilingual system prompts.
-   Vault hygiene (Gardener): A specialised agent that proposes metadata and structural improvements to the vault based on a shared ontology.
-   Knowledge graph: Maintaining a formal graph structure of note connections (wikilinks) and metadata.
-   Ontology management: Defining and enforcing a consistent vocabulary (concepts, entities) across the vault.

---

## 2. Core architecture and design patterns

### Architectural pattern

The system follows a _Service-Oriented Architecture (SOA)_ adapted for a monolithic client-side application.

-   **Services** (eg `GraphService`, `ProviderRegistry`) encapsulate business logic and are instantiated as singletons in `main.ts`.
-   **Strategy pattern** is used for the embedding layer (`RoutingEmbeddingService` switches between `Local` and `Gemini`).
-   **Facade pattern**: `GraphService` acts as a facade over the complex `WebWorker` <-> `MainThread` communication. It provides high-level methods like `getGraphEnhancedSimilar` for views.
-   **Delegation pattern**: `AgentService` delegates search and context assembly to `SearchOrchestrator` and `ContextAssembler`. It exposes `reflexSearch` for fast-path UI feedback.
-   **Plan-review-apply pattern**: Used by the `GardenerService` to ensure user oversight for vault modifications.
-   **Safe Mutation**: `MetadataManager` centralises all vault frontmatter updates and link rewiring. It leverages native Obsidian APIs (`parseLinktext`, `frontmatterLinks`) to ensure robust, AST-based resolution that is 100% consistent with the vault's internal index.

### Brain vs Body

-   **The body (views)**: React is NOT used. Views (`ResearchChatView.ts`) are built using native DOM manipulation or simple rendering helpers to keep the bundle size small and performance high. State is local to the view.
-   **The brain (services)**: All heavy lifting happens in services. Views never touch `app.vault` directly; they ask dedicated managers like `VaultManager` or `MetadataManager` to perform operations.

### Dependency injection

Manual Dependency Injection is used in `main.ts`. Services are instantiated in a specific order and passed via constructor injection to dependent services.

```typescript
// main.ts
this.geminiProvider = new GeminiProvider(settings); // Implements IModelProvider, IReasoningClient, IEmbeddingClient
this.providerRegistry = new ProviderRegistry(settings, app, this.geminiProvider); // Manages available AI providers (Gemini, Ollama)
this.embeddingService = new RoutingEmbeddingService(..., this.geminiProvider); // Injects dependency
this.graphService = new GraphService(..., this.embeddingService); // Injects dependency
```

---

## 3. Detailed Data Flow

### 3.1. The "Vectorization" pipeline (indexing)

#### Indexing pipeline architecture

1.  **Intent**: Converts raw markdown edits into searchable vector embeddings and graph relationships.
2.  **Trigger mechanism**: `Event: vault.on('modify')` (Debounced).
3.  **The "black box" contract**:
    -   **Input**: `TFile`
    -   **Output**: `OramaDocument` + `GraphNode`
4.  **Mechanics**:

```mermaid
flowchart LR
    A[File modified] --> B(VaultManager)
    B --> C{Hash changed?}
    C -- No --> D[Skip]
    C -- Yes --> E(GraphService)
    E --> F[Worker message]
    F --> G(Graphology: update edges)
    H --> I(Prep: Semantic context)
    I --> J(Orama: upsert chunks)
    J --> K[Hot Store: IndexedDB]
    K --> L[Cold Store: Vault File - Slimmed]
```

1.  **Processing details**:

-   **Excalidraw sanitization**: The worker automatically detects and strips `compressed-json` blocks from drawings, preserving only the actual text labels to prevent high-entropy JSON metadata from "poisoning" the vector space.
-   **Fence-aware chunking**: `semanticSplit` (in `src/utils/indexer-utils.ts`) never splits inside fenced code blocks: fences that fit the chunk budget (`DEFAULT_MAX_CHUNK_CHARACTERS`, 2000) stay atomic, header-like comment lines inside fences are not treated as structural headers, and oversized fences split at line boundaries only (a single line longer than the budget is hard-sliced as the last resort). Interior chunks of an oversized fence are re-balanced with synthetic fence lines that match the original marker, marker length, and language, so every excerpt opens and closes its own fence.
-   **Byte-exact chunk offsets**: `splitWithOffsets` emits literal slices of the source (paragraph split, then line split, with a ~10% carry overlap between consecutive chunks). Excerpt offsets always address the raw document, so the hydration anchor (`anchorHash`, hashed from the raw file slice — never from `chunk.text`) and highlight offsets transfer byte-exactly from the indexer worker to hydration; the additive `fenceAugmented` flag marks excerpts carrying synthetic lines while offsets stay raw bounds. `tests/utils/indexer-utils.test.ts` and `tests/indexer_anchor_hash.test.ts` pin the contract (including CRLF documents).
-   **Semantic context injection**: The system pre-pends a standard header (Title, Folder Structure, Topics, Tags, Author) to every document chunk. This creates "semantic bridges" that allow the index to associate concepts even without explicit Wikilinks.
-   **Implicit Graph Injection**: The indexing worker actively monitors the `implicitFolderSemantics` matrix to inject physical folder paths as structural graph edges (`source: implicit-folder`). It leverages efficient `aliasMap` validation to securely promote valid overarching directories directly into the semantic graph space without cluttering the WebGL visualization with generic storage names like `/Inbox/`.
-   **Hybrid storage (Slim-Sync)**:
    -   **Hot Store (IndexedDB)**: The primary, full-content Orama state used for fast local searches. This is sharded by model hash (eg `orama_index_<model-hash>`) to ensure isolation between different embedding models.
    -   **Persistence safety**: To prevent split-brain collisions between the main thread and the background worker, the main thread uses a separate `orama_index_buffer_<model-hash>` namespace for its serialization buffers.
    -   **Cold Store (Vault File)**: A "slim" serialized version synced to the `.vault-intelligence` folder, sharded by model hash (eg `graph-state-<model-hash>.msgpack`). To ensure cross-device efficiency, actual note content is stripped from the documents (`content: ""`) before save.
-   **Serial Queue**: `GraphService` implements a serial `processingQueue` to handle rate limiting and prevent worker overload.

### 3.1.1 Graph Link Resolution (Systemic Path Resolution)

To support Obsidian's flexible `[[Basename]]` linking without creating "Ghost Nodes", the `GraphService` maintains a global alias map.

1.  **Synchronization**: `GraphService.syncAliases()` iterates all vault files and maps `basename.toLowerCase() -> fullPath`.
2.  **Worker Update**: This map is pushed to the `IndexerWorker`.
3.  **Resolution**: During indexing, `resolvePath` uses this map to canonicalize all links (eg `[[Agentic AI]]` -> `Ontology/Concepts/Agentic AI.md`).

### 3.2. Search and answer loop (data flow)

#### The RAG cycle

1.  **Intent**: User asks a question in the chat.
2.  **Mechanics**:

```mermaid
sequenceDiagram
    participant U as User
    participant V as ResearchChatView
    participant A as AgentService
    participant TR as ToolRegistry
    participant S as SearchOrchestrator
    participant RC as IReasoningClient (eg GeminiProvider)
    participant CA as ContextAssembler
    participant GS as GraphService
    participant IW as IndexerWorker

    Note over U,V: User interaction
    U->>V: Types question
    
    rect rgb(235, 235, 235)
    Note over V,GS: Loop 1 (Reflex Search) - Spotlight
    V->>A: reflexSearch(query)
    A->>S: searchReflex(query)
    S-->>V: Raw top-K candidates
    V->>U: Display "Spotlight" results
    end

    Note over V,A: Intent expansion
    V->>A: chat(history, msg)
    A->>RC: generateMessage()
    RC-->>A: Request Tool: "vault_search" (incl. rawContent parts)
    A->>TR: execute("vault_search")
    TR->>S: search(query)

    rect rgb(240, 240, 240)
    Note over S,IW: Hybrid Search (Seed Phase)
    S->>GS: search(query)
    GS->>IW: vector_search(query)
    IW-->>GS: Vector Results
    S->>GS: keywordSearch(query)
    GS->>IW: keyword_search(query)
    IW-->>GS: Keyword Results
    end

    rect rgb(230, 240, 255)
    Note over S,IW: Graph Expansion Phase
    S->>GS: getNeighbors(seeds)
    GS->>IW: traverse_graph(seeds)
    IW-->>GS: Neighbors
    end
 
    rect rgb(255, 245, 230)
    Note over S,GS: GARS Scoring Phase
    S->>GS: getBatchCentrality(candidates)
    GS->>IW: centrality_calc(candidates)
    IW-->>GS: Centrality Scores
    S->>S: calculateGARS()
    end
 
    S-->>V: Ranked Hollow Results
    Note over V,GS: Hydration Phase (Main Thread)
    V->>GS: hydrateResults(hollow)
    GS->>VM: readFile(path)
    VM-->>GS: Note Content
    GS-->>V: Hydrated Results (Context & Excerpts)
    
    V->>A: chat(history, hydrated)
    A->>RC: generateMessage(context)
    RC-->>A: Final Answer
    A-->>V: Display Answer
    V-->>U: Read Answer
```

1.  **Tool calling loop (control flow)**:

The `AgentService` uses a deliberative loop to handle multiple tool calls (up to `maxAgentSteps`) before providing a final answer. In Version 8.1.0, this loop is implemented as an asyhchronous generator (`chatStream`) that yields partial results (tokens and status) to the UI.

#### Streaming architecture

1.  **Token-driven UI**: `GeminiProvider` yields raw tokens immediately as they arrive from the Google AI SDK.
2.  **Stateful Metadata Aggregation**: The provider maintains state during the stream to capture and aggregate structural metadata (eg `thought_signature`) that may be split across multiple chunks, ensuring perfect reconstruction of conversation history.
3.  **Status Interleaving**: `AgentService` interleaves text tokens with tool status updates (eg `isThinking: true`) in the same stream.
4.  **Recursive Orchestration**: If a tool is called, the `chatStream` recursion handles subsequent LLM calls while continuing to yield to the original UI consumer.
5.  **Cancellation (AbortSignal)**: A shared `AbortSignal` is passed from the View to the Provider. If aborted, the loop breaks instantly, and any active network requests are terminated.
6.  **Flicker-free Render Swap**: `ResearchChatView` performs throttled (100ms) Markdown rendering into a detached off-screen element, followed by a synchronous `appendChild` swap. This preserves smooth streaming while providing real-time formatting without layout thrashing.

```mermaid

flowchart TD
  Start[User Prompt] --> Agent[AgentService: chat]
  Agent --> LLM[IReasoningClient: generateMessage]
  LLM --> Check{Action?}
  Check -- "Function Call" --> Exec[ToolRegistry: execute]
  Exec --> LLM
  Check -- "Final Response" --> Final[Return Answer]

  subgraph Tools Available
    T1[Vault Search]
    T2[Google Search]
    T3[Read URL]
    T4[Code Execution]
    T5[Graph Connections]
  end
  Exec -.-> T1
  Exec -.-> T2
  Exec -.-> T3
  Exec -.-> T4
  Exec -.-> T5
```

### 3.3. Context assembly (relative accordion)

To maximise the utility of the context window while staying within precise token budgets extracted from LLM usage metadata, the `ContextAssembler` employs **Relative Accordion Logic** to dynamically scale document density based on the gap between the top match and secondary results:

| Relevance Tier | Threshold | Strategy |
| :--- | :--- | :--- |
| **Primary** | >= 90% of top | Full file content (subject to 10% soft limit cap). |
| **Supporting** | >= 70% of top | Contextual snippets extracted around search terms. |
| **Structural** | >= 35% of top | Note structure (headers) only. Capped at top 10 files. |
| **Filtered** | < 35% of top | Skipped entirely to reduce prompt noise. |

#### Hybrid score calibration

To ensure keyword matches do not overwhelm semantic similarity, the `SearchOrchestrator` applies a **Sigmoid Calibration** to BM25 scores before blending.

The formula used is:
`normalizedScore = score / (score + keywordWeight)`

Where `keywordWeight` (default `1.2`) is a configurable parameter in the plugin settings. This ensures that while keyword scores are unbounded, the normalized result always approaches `1.0` asymptotically, preserving ranking granularity without breaking the 0-100% scale.

This "Relative Ranking" approach ensures that even in large vaults, the agent only receives high-confidence information, preventing "hallucination by bloat".

The keyword calibration limits only the keyword signal; the composite Reflex score can legitimately exceed 1.0 because it blends two fusion layers (the indexer worker pre-blends keyword evidence into vector similarity with a ceiling of 1.5, and the orchestrator blend divides a dual match's `vector + sigmoid` sum by `HYBRID_VECTOR_DIVIDER` of 1.5). The Researcher spotlight therefore displays this composite as a relative number without a "%" unit; ranking semantics (hybrid preference, vector trust, minimum-similarity floor) are locked by regression tests in `tests/services/SearchOrchestrator.test.ts`.

#### Fence-balanced excerpts

Excerpt emission never breaks the fence contract either: `ResultHydrator` balances aligned excerpts (including the anchorless fallback) before snippet cleaning, and `ContextAssembler` applies the same balancing to the last raw emission paths — primary-tier full-file injection and both snippet-clipping paths. An excerpt that begins or ends inside a fenced code block gains synthetic opener and closer lines matching the original fence (including fences the source note leaves open), so an unterminated excerpt can no longer swallow subsequent documents in the assembled context. `tests/services/ContextAssembler.test.ts` pins these paths, including CRLF input and byte-identical fenceless output.

### 3.4. Dynamic model ranking and fetching

The `ModelRegistry` synchronises available Gemini models and ranks them to ensure the user always has access to the most capable stable versions.

1.  **Fetch**: Models are fetched from the Google AI API and cached locally.
2.  **Scoring**: A weighted scoring system (`ModelRegistry.sortModels`) ranks models based on:
    -   **Tier**: Gemini 3 > Gemini 2.5 > Gemini 2 > Gemini 1.5.
    -   **Capability**: Pro > Flash > Lite.
    -   **Stability**: Preview or Experimental versions receive a penalty.
3.  **Budget Scaling**: When switching models, `calculateAdjustedBudget` ensures the user's context configuration scales proportionally (eg if a user sets a 10% budget on a 1M model, it scales to 10% on a 32k model).

### 3.5. Model fetching and budget scaling (metadata flow)

#### Dynamic model reconfiguration

1.  **Intent**: Synchronize available Gemini models and ensure context budgets are scaled proportionally to model limits.
2.  **Mechanics**:

```mermaid
sequenceDiagram
    participant S as SettingsView
    participant R as ModelRegistry
    participant G as GeminiAPI
    participant L as LocalStorage

    S->>R: fetchModels(apiKey)
    R->>G: GET /v1beta/models
    G-->>R: List of models + limits
    R->>L: Save to cache
    R-->>S: Update UI dropdowns
    S->>R: calculateAdjustedBudget(oldId, newId)
    R-->>S: New scaled budget value
```

1.  Models are ranked based on their capabilities (Flash vs Pro) and version (Gemini 3 > 2 > 1.5). Preview and experimental models receive a penalty in ranking to prefer stable releases for the main user interface.

### 3.6. System mechanics and orchestration

-   **Pipeline registry**:
 There is no central registry. Pipelines are implicit in the event listeners registered by `GraphService` in `registerEvents()`.
-   **Extension points**: Currently closed. New pipelines require modifying `GraphService`.
-   **The event bus**:
    The plugin relies on Obsidian's global `app.metadataCache` and `app.vault` events.
    -   `UI Events`: Handled by Views.
    -   `System Events`: Handled by `VaultManager`.

### 3.7. The "Gardening" cycle (vault hygiene)

#### Gardener plan-act cycle

1.  **Intent**: Systematic improvement of vault metadata and structure.
2.  **Trigger mechanism**: Manual command or periodic background scan.
3.  **The "black box" contract**:

-   **Input**: Vault subset + Ontology context.
-   **Output**: Interactive Gardener Plan (JSON-in-Markdown).

1.  **Stages**:

```mermaid

flowchart TD
  A[Start Analysis] --> B(Consult Ontology)
  B --> C(Scan recent files)
  C --> D(LLM: Generate plan)
  D --> E[Write .md plan file]
  E --> F(User: Review UI)
  F -- Reject --> G[Delete plan]
  F -- Apply --> H(MetadataManager: Update FM)
  H --> I[Record check in StateService]
```

---

## 4. Control flow and interfaces

### 4.1. Core Service Relationships

```mermaid
classDiagram
    class AgentService {
        +chat(history, msg): Promise<any>
        +reflexSearch(query, limit): Promise<VaultSearchResult[]>
        +prepareContext(msg): Promise<ChatMessage>
    }
    class ToolRegistry {
        +getTools()
        +execute(tool)
    }
    class SearchOrchestrator {
        +search(query)
    }
    class ContextAssembler {
        +assemble(results, query, budgetTokens)
    }
    class GraphService {
        +initialize()
        +search()
    }
    class WorkerLifecycleManager {
        +initializeWorker()
        +shutdownWorker()
        +commitRestart()
    }
    class EventDebouncer {
        +registerEvents()
        +flushPending()
    }
    class ResultHydrator {
        +hydrate(results)
    }
    class VaultManager {
        +readFile(file)
        +onModify(callback)
    }
    class IndexerWorker {
        +search(vector)
        +updateFile()
    }
    class ProviderRegistry {
        +getReasoningClient(providerId)
        +getEmbeddingClient(providerId)
    }
    class GeminiProvider {
        +Google Generative AI SDK
    }
    class OllamaProvider {
        +Local Inference API
    }
    class McpClientManager {
        +getAvailableTools()
        +executeTool(name, args)
    }

    AgentService --> ToolRegistry : executes tools
    AgentService --> SearchOrchestrator : delegates search
    AgentService --> ContextAssembler : delegates RAG
    AgentService --> IReasoningClient : calls provider interface
    AgentService --> McpClientManager : initializes tools
    ToolRegistry --> GraphService : uses for graph tools
    ToolRegistry --> SearchOrchestrator : uses for search tool
    ToolRegistry --> McpClientManager : dynamically delegates tools
    class TR_VAULT_SEARCH["Tool: vault_search"]
    class TR_READ_NOTE["Tool: read_note"]
    TR_VAULT_SEARCH ..> SearchOrchestrator : calls
    TR_READ_NOTE ..> FileTools : calls
    SearchOrchestrator --> GraphService : uses index
    GraphService --> WorkerLifecycleManager : delegates lifecycle
    GraphService --> EventDebouncer : buffers file events
    GraphService --> ResultHydrator : hydrates results
    EventDebouncer --> VaultManager : monitors vault
    GraphService ..> IndexerWorker : via Comlink
    GeminiProvider ..|> IReasoningClient : implements
    GeminiProvider ..|> IEmbeddingClient : implements
    GeminiProvider ..|> IModelProvider : implements
```

### 4.2. Tool Execution Control Flow

The `AgentService` manages a deliberative loop where it consults the LLM, executes proposed tool calls, and feeds the results back into the conversation context until a final answer is reached or the step limit is hit.

```mermaid
flowchart TD
    subgraph "Agent Loop"
        Start[User Query] --> Agent[AgentService: chat]
        Agent --> Build[Assemble initial context]
        Build --> LLM[IReasoningClient: generateMessage]
        LLM --> Decision{Action?}
        Decision -- "Function Call" --> Exec[ToolRegistry: execute]
        Exec --> Feedback[Append Tool Result to History]
        Feedback --> LLM
        Decision -- "Text Content" --> Final[Return Answer to View]
        Decision -- "Max steps hit" --> Timeout[Return Partial/Error Answer]
    end

    subgraph "Tool Implementation"
        Exec --> T1[vault_search]
        Exec --> T2[google_search]
        Exec --> T3[read_note]
        Exec --> T4[computational_solver]
        
        T1 --> SO[SearchOrchestrator]
        T3 --> FT[FileTools]
        T4 --> RC[IReasoningClient: solveWithCode]
    end
```

### Service interface documentation

#### `IProvider`

Defines the lifecycle of an AI provider.

```typescript
export interface IProvider {
    initialize?(): Promise<void>;
    terminate?(): Promise<void>;
}
```

#### `IReasoningCapabilities`

Defines the features supported by a reasoning provider.

```typescript
export interface IReasoningCapabilities {
    supportsCodeExecution: boolean;
    supportsStructuredOutput: boolean;
    supportsTools: boolean;
    supportsWebGrounding: boolean;
}
```

#### `IModelProvider`

Unified interface for reasoning and lifecycle.

```typescript
export interface IModelProvider extends IProvider, IReasoningCapabilities {}
```

#### `IReasoningClient`

Contract for chat and reasoning capabilities.

```typescript
export interface IReasoningClient {
    generateMessage(messages: UnifiedMessage[], options: ChatOptions): Promise<UnifiedMessage>;
    generateMessageStream(messages: UnifiedMessage[], options: ChatOptions): AsyncGenerator<StreamChunk>;
    generateStructured<T>(messages: UnifiedMessage[], schema: z.ZodType<T>, options: ChatOptions): Promise<T>;
    searchWithGrounding(query: string): Promise<{ text: string }>;
    solveWithCode(prompt: string): Promise<{ text: string }>;
}

/**
 * Exact History Preservation
 * 
 * To support reasoning models (Gemini 3) that utilize multi-part messages
 * (including hidden thought/signature parts), the system captures the 
 * raw SDK response parts in `UnifiedMessage.rawContent`. This ensures 
 * history is reconstructed exactly as the provider expects in tool loops.
 */
```

#### `IEmbeddingClient`

Contract for vector embedding generation.

```typescript
export interface IEmbeddingClient {
    embedQuery(text: string, priority?: EmbeddingPriority): Promise<{ vector: number[], tokenCount: number }>;
    embedDocument(text: string, title?: string, priority?: EmbeddingPriority): Promise<{ vectors: number[][], tokenCount: number }>;
    updateConfiguration?(): void;
}
```

#### `WorkerAPI` (Comlink interface)

The contract exposed by the Web Worker to the main thread.

```typescript
export interface WorkerAPI {
    initialize(config: WorkerConfig, fetcher?: unknown, embedder?: (text: string, title: string) => Promise<number[]>): Promise<void>;
    updateFile(path: string, content: string, mtime: number, size: number, title: string): Promise<void>;
    getFileStates(): Promise<Record<string, { mtime: number, hash: string }>>;
    deleteFile(path: string): Promise<void>;
    renameFile(oldPath: string, newPath: string): Promise<void>;
    search(query: string, limit?: number): Promise<GraphSearchResult[]>;
    keywordSearch(query: string, limit?: number): Promise<GraphSearchResult[]>;
    searchInPaths(query: string, paths: string[], limit?: number): Promise<GraphSearchResult[]>;
    getSimilar(path: string, limit?: number): Promise<GraphSearchResult[]>;
    getNeighbors(path: string, options?: { direction?: 'both' | 'inbound' | 'outbound'; mode?: 'simple' | 'ontology'; decay?: number }): Promise<GraphSearchResult[]>;
    getCentrality(path: string): Promise<number>;
    getBatchCentrality(paths: string[]): Promise<Record<string, number>>;
    getBatchMetadata(paths: string[]): Promise<Record<string, { title?: string, headers?: string[] }>>;
    getFileState(path: string): Promise<{ mtime: number, hash: string } | null>;
    updateAliasMap(map: Record<string, string>): Promise<void>;
    saveIndex(): Promise<Uint8Array>;
    loadIndex(data: string | Uint8Array): Promise<void>;
    updateConfig(config: Partial<WorkerConfig>): Promise<void>;
    clearIndex(): Promise<void>;
    fullReset(): Promise<void>;
}
```

#### `IOntologyService` (Internal)

Manages the knowledge model and classification rules.

```typescript
export interface IOntologyService {
    getValidTopics(): Promise<{ name: string, path: string }[]>;
    getOntologyContext(): Promise<{ folders: Record<string, string>, instructions?: string }>;
    validateTopic(topicPath: string): boolean;
}
```

#### `IModelRegistry` (Static Interface)

Registers and sorts available AI models.

```typescript
export interface ModelDefinition {
    id: string;
    label: string;
    provider: 'gemini' | 'local';
    inputTokenLimit?: number;
    outputTokenLimit?: number;
}

export class ModelRegistry {
    public static fetchModels(app: App, apiKey: string, cacheDurationDays?: number): Promise<void>;
    public static getChatModels(): ModelDefinition[];
    public static getEmbeddingModels(provider?: 'gemini' | 'local'): ModelDefinition[];
    public static getGroundingModels(): ModelDefinition[];
    public static calculateAdjustedBudget(current: number, oldId: string, newId: string): number;
}
```

#### `GraphService` (Facade)

Manages the semantic graph and vector index worker.

```typescript
export class GraphService {
    public initialize(): Promise<void>;
    public search(query: string, limit?: number): Promise<GraphSearchResult[]>;
    public keywordSearch(query: string, limit?: number): Promise<GraphSearchResult[]>;
    public getSimilar(path: string, limit?: number): Promise<GraphSearchResult[]>;
    public getNeighbors(path: string, options?: any): Promise<GraphSearchResult[]>;
    public getGraphEnhancedSimilar(path: string, limit: number): Promise<GraphSearchResult[]>;
    public scanAll(forceWipe?: boolean): Promise<void>;
    public forceSave(): Promise<void>;
}
```

#### `SearchOrchestrator`

Orchestrates hybrid search strategies.

```typescript
export class SearchOrchestrator {
    public search(query: string, limit: number): Promise<VaultSearchResult[]>;
}
```

#### `ContextAssembler`

Assembles "context windows" for the Reasoning Engine by aggregating search results, respecting token budgets, and employing dynamic compression.

```typescript
export class ContextAssembler {
    public assemble(results: VaultSearchResult[], query: string, budgetTokens: number): Promise<{ context: string; usedFiles: string[] }>;
}
```

#### `WorkerLifecycleManager`

Manages the lifecycle of the background worker, handling initialization, persistence state (saving/loading), and safe shutdown/restart sequences.

```typescript
export class WorkerLifecycleManager {
    public initializeWorker(forceWipe?: boolean): Promise<boolean>;
    public updateConfig(settings: VaultIntelligenceSettings): Promise<void>;
    public requestSave(): void;
    public cancelPendingSave(): void;
    public saveState(): Promise<void>;
    public loadState(): Promise<boolean>;
    public shutdownWorker(): Promise<void>;
    public commitRestart(forceWipe?: boolean): Promise<boolean>;
}
```

#### `EventDebouncer`

Buffers and debounces real-time file changes from the Obsidian Vault to prevent thrashing the indexing worker.

```typescript
export class EventDebouncer {
    public registerEvents(onDelete: (path: string) => void): void;
    public isPathExcluded(path: string): boolean;
    public processBatch(files: TFile[]): Promise<void>;
    public pause(): void;
    public resume(): void;
    public flushPending(): Promise<void>;
    public clearQuarantine(): void;
}
```

#### `ResultHydrator`

Service responsible for hydrating "hollow" search results from the worker with actual content from the Obsidian vault. Handles drift detection.

```typescript
export interface HydrationResult {
    driftDetected: TFile[];
    hydrated: GraphSearchResult[];
}

export class ResultHydrator {
    public hydrate(results: GraphSearchResult[]): Promise<HydrationResult>;
}
```

#### `StorageProvider`

StorageProvider abstracts IndexedDB access for both Main Thread and Web Worker. Used for the "Hot Store" in the Hybrid Slim-Sync architecture.

```typescript
export class StorageProvider {
    public put(storeName: string, key: string, value: unknown): Promise<void>;
    public get(storeName: string, key: string): Promise<unknown>;
    public clear(): Promise<void>;
    public delete(storeName: string, key: string): Promise<void>;
}
```

#### `ScoringStrategy`

Encapsulates the heuristic scoring logic for search results.

```typescript
export class ScoringStrategy {
    public calculateTitleScore(titleLower: string, queryLower: string): number | null;
    public calculateExactBodyScore(contentLower: string, queryLower: string): number | null;
    public calculateFuzzyScore(tokens: string[], contentLower: string): number;
    public boostHybridResult(vectorScore: number, keywordMatch?: ScoringResult): number;
    public calculateGARS(similarity: number, centrality: number, activation: number, weights: any): number;
}
```

#### `VaultManager`

VaultManager abstracts Obsidian vault operations to decouple core logic from the Obsidian API.

```typescript
export class VaultManager {
    public getMarkdownFiles(): TFile[];
    public readFile(file: TFile): Promise<string>;
    public getFileByPath(path: string): TFile | null;
    public onModify(callback: (file: TFile) => void): void;
    public onDelete(callback: (path: string) => void): void;
    public onRename(callback: (oldPath: string, newPath: string) => void): void;
    public getFileStat(file: TFile): { basename: string, mtime: number, size: number };
}
```

#### `AgentService`

Orchestrates the AI agent activities, manages tool execution, chat history, and context assembly.

```typescript
export class AgentService {
    public chat(messages: ChatMessage[], currentPrompt: string, contextFiles?: TFile[], options?: any): Promise<{ createdFiles: string[]; files: string[]; text: string }>;
    public chatStream(messages: ChatMessage[], currentPrompt: string, contextFiles?: TFile[], options?: any): AsyncIterableIterator<StreamChunk>;
    public prepareContext(inputMessage: string, modelId?: string): Promise<{ contextFiles: TFile[], cleanMessage: string, warnings: string[] }>;
    public reflexSearch(query: string, limit: number): Promise<VaultSearchResult[]>;
}
```

#### `McpClientManager`

Manages connections to standalone Model Context Protocol (MCP) servers, executing tools and retrieving resources.

```typescript
export class McpClientManager implements IProvider {
    public initialize(): Promise<void>;
    public terminate(): Promise<void>;
    public getAvailableTools(): Promise<IToolDefinition[]>;
    public executeTool(namespaceName: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<{ text: string }>;
    public getAvailableResources(): Promise<Record<string, unknown>[]>;
    public readResource(serverId: string, uri: string): Promise<Record<string, unknown>>;
}
```

#### `MetadataManager`

Centralizes and safely manages vault modifications and frontmatter updates to prevent race conditions.

```typescript
export class MetadataManager {
    public updateFrontmatter(file: TFile, updates: (frontmatter: Record<string, unknown>) => void): Promise<void>;
    public replaceLinksAsync(filePaths: string[], sourceTopic: string, targetTopic: string): Promise<void>;
    public hasKey(file: TFile, key: string): boolean;
    public getKeyValue(file: TFile, key: string): unknown;
    public createFolderIfMissing(path: string): Promise<void>;
    public createFileIfMissing(path: string, content: string): Promise<void>;
}
```

#### `ProviderRegistry`

Central registry for instantiating and retrieving reasoning and embedding clients dynamically.

```typescript
export class ProviderRegistry {
    public getReasoningClient(modelId?: string): IReasoningClient;
    public getEmbeddingClient(provider?: 'gemini' | 'local' | 'ollama'): IEmbeddingClient;
    public getModelProvider(modelId?: string): IModelProvider;
}
```

---

## 5. Magic and configuration

### Constants reference (`src/constants.ts`)

| Constant | Value | Description |
| :--- | :--- | :--- |
| `WORKER_INDEXER_CONSTANTS.SEARCH_LIMIT_DEFAULT` | `5` | Default number of results for vector search. |
| `WORKER_INDEXER_CONSTANTS.SIMILARITY_THRESHOLD_STRICT` | `0.001` | Minimum cosine similarity to consider a note "related". |
| `WORKER_INDEXER_CONSTANTS.KEYWORD_TOLERANCE` | `2` | Levenshtein distance allowed for fuzzy keyword matching. |
| `WORKER_INDEXER_CONSTANTS.DEFAULT_MAX_CHUNK_CHARACTERS` | `2000` | Chunk budget for semantic splitting; oversized sections and fences split into fence-balanced, byte-exact chunks. |
| `WORKER_INDEXER_CONSTANTS.RECALL_THRESHOLD_PERMISSIVE` | `1.0` | Orama threshold setting for maximum recall (Permissive/OR logic). |
| `SEARCH_CONSTANTS.CHARS_PER_TOKEN_ESTIMATE` | `4` | Heuristic for budget calculation (English). |
| `SEARCH_CONSTANTS.SINGLE_DOC_SOFT_LIMIT_RATIO` | `0.10` | Prevent any single doc from starving others in context assembly. |
| `GARDENER_CONSTANTS.PLAN_PREFIX` | `"Gardener Plan"` | Prefix for generated hygiene plans. |
| `WORKER_CONSTANTS.CIRCUIT_BREAKER_RESET_MS` | `300000` | (5 mins) Time before retrying a crashed worker. |

### Anti-pattern watchlist

1.  **Direct `app.vault` access in views**: NEVER access the vault directly in a View for write operations. Use `VaultManager` or `MetadataManager`.
2.  **Blocking the main thread**: NEVER perform synchronous heavy math or huge JSON parsing on the main thread. Use the indexer worker.
3.  **Local state in services**: Services should remain stateless where possible, deferring state to `settings` or the `GardenerStateService`.

---

### 6. External integrations

### LLM provider abstraction

As of Version 8.1.0, the system is provider-agnostic and uses a `ProviderRegistry` to dynamically manage multiple AI engines. While Google Gemini is the default cloud implementation (`GeminiProvider`), it also supports fully local models (`OllamaProvider`). All core services (`AgentService`, `GardenerService`, `SearchOrchestrator`) communicate via generic interfaces:

-   **Reasoning**: `IReasoningClient` (Messages, Structured JSON, Grounding, Code).
-   **Embeddings**: `IEmbeddingClient` (Vectors).
-   **Capabilities**: `IModelProvider` (Flag-based feature detection).

### Failover and retry logic

-   **API Clients**: Providers should implement internal retry logic (eg exponential backoff for `429 Too Many Requests`). `GeminiProvider` uses this for all model interactions.
-   **Local worker**: Implements a "Progressive Stability Degradation" (ADR-003). If the worker crashes, it restarts with simpler settings (threads -> 1, SIMD -> off).

---

## 7. Developer onboarding guide

### Build pipeline

-   **Tool**: `esbuild`.
-   **Config**: `esbuild.config.mjs`.
-   **Worker bundling**: The worker source (`src/workers/*.ts`) is inlined into base64 strings and injected into `main.js` using `esbuild-plugin-inline-worker`. This allows the plugin to remain a single file distributable.

### Testing strategy

-   **Automated tests**:
    -   Unit tests for utilities (eg link parsing).
    -   Regression tests for worker-side token accumulation logic (`tests/worker_accumulation.test.ts`).
    -   Lifecycle and sharding integration tests for `GraphService`.
-   Manual testing:
    -   Use the "Debug Sidebar" (in Dev settings) to inspect the Worker state.
    -   Use `npm run dev` to watch for changes and hot-reload.
