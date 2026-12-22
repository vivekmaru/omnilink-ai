# Hybrid Search, Vector Embeddings & Offline Fallbacks

This document details the retrieval architecture of **OmniLink AI**, explaining the differences between **Generative LLMs**, **Vector Embedding Models (`gemini-embedding-001`)**, the **Local Mathematical Algorithm (`term-hash-v1`)**, and **SQLite FTS5 BM25**, as well as the resilience strategies built into the engine.

---

## 🧠 1. Model & Engine Classification: Who Does What?

OmniLink AI does not rely on a single AI model. Instead, it pairs three distinct tiers of computation:

```mermaid
flowchart TD
    subgraph UserQuery ["User Search or RAG Question"]
        Q["'Kubernetes pod orchestration'"]
    end

    subgraph Tier1 ["Tier 1: Lexical Inverted Index (Local)"]
        FTS["SQLite FTS5 BM25 Engine"]
        FTS_OUT["Ranked Keyword Matches<br/>(Exact token & prefix matches)"]
        FTS --> FTS_OUT
    end

    subgraph Tier2 ["Tier 2: Dense Vector Semantics (Cloud/Offline)"]
        API_CHECK{"Gemini API<br/>Available?"}
        EMB["gemini-embedding-001<br/>(768-d MRL Neural Vector)"]
        HASH["term-hash-v1<br/>(768-d Local Math Hash)"]
        API_CHECK -- Yes --> EMB
        API_CHECK -- No / 404 / Offline --> HASH
        EMB --> COS["Cosine Similarity Scan<br/>Sim(q, v) >= 0.1"]
        HASH --> COS
        COS --> VEC_OUT["Ranked Semantic Matches<br/>(Conceptual similarity)"]
    end

    subgraph Fusion ["Tier 3: Rank Fusion"]
        RRF["Reciprocal Rank Fusion (RRF)<br/>RRF(d) = 1/(60+r_fts) + 1/(60+r_vec)"]
        FTS_OUT --> RRF
        VEC_OUT --> RRF
    end

    subgraph Tier4 ["Tier 4: Generative LLM Synthesis"]
        LLM["Gemini 3.7 Flash / Flash-Lite<br/>(Generative Chat LLM)"]
        RRF --> LLM
        LLM --> ANSWER["Grounded Synthesis & Markdown Citations"]
    end
```

### Classification Comparison

| Component | Category | Neural Network? | External API? | Purpose in OmniLink AI |
| :--- | :--- | :--- | :--- | :--- |
| **`gemini-3.5-flash-lite`** and **`gemini-helium`** (Google defaults) | **Generative LLM** | Yes (Transformer) | Yes | Reads web pages, writes TL;DR summaries, extracts key takeaways, and synthesizes answers in *Ask Repository*. |
| **`gemini-embedding-001`** | **Embedding Model** | Yes (Encoder) | Yes | Converts text into 768-dimensional mathematical coordinates for deep conceptual similarity. |
| **`term-hash-v1`** | **Deterministic Algorithm** | **No** (Local Math) | **No** (0ms) | Generates local 768-dimensional normalized frequency vectors for installs without an embedding provider. Search compares them only with other `term-hash-v1` vectors. |
| **`SQLite FTS5`** | **Inverted Index Engine** | **No** (BM25 Index) | **No** (Local SQLite) | Instant exact keyword, phrase, author, domain, and token prefix matching. |

---

## 🔍 2. Deep Dive: `gemini-embedding-001` vs `term-hash-v1`

### A. `gemini-embedding-001` (Neural Semantic Vector Model)
Unlike generative models that generate conversational text, `gemini-embedding-001` takes text as input and outputs a **dense list of floating-point numbers**:

$$\vec{v} = [-0.02703, 0.01870, -0.01382, \dots] \in \mathbb{R}^{768}$$

- **Semantic Understanding**: Words with different spelling but identical meaning map to adjacent points in 768-dimensional space.
  - Sentence A: *"Deploying microservices on Kubernetes cluster"*
  - Sentence B: *"Cloud-native orchestration with k8s and pods"*
  - **Shared Words**: Almost zero.
  - **Cosine Similarity**: $\cos(\theta) \approx 0.89$ (High similarity match).

- **Matryoshka Representation Learning (MRL)**:
  `gemini-embedding-001` natively supports MRL. OmniLink requests `outputDimensionality: 768`, allowing the vector database to store compact 768-float binary buffers (3,072 bytes per bookmark) rather than 3,072-float buffers, saving 75% memory with negligible loss in retrieval quality.

---

### B. `term-hash-v1` (Local Mathematical Hash Vector)
Built directly into [`server/hybridSearch.ts`](file:///Users/vivek/antigravity/OmniLink-AI---Smart-Link-Repository/server/hybridSearch.ts), `term-hash-v1` is an in-memory, deterministic algorithm:

1. **Tokenization**: Extracts lowercase alpha-numeric terms ($L > 2$ chars) from title, tags, and summary.
2. **Bit-Shift Hashing**: Computes 32-bit integer polynomial hashes for each word:
   $$\text{hash} = ((\text{hash} \ll 5) - \text{hash}) + \text{charCode}$$
3. **Dimensional Projection**: Maps hashes modulo 768 with alternating signs to avoid collision bias.
4. **Euclidean Normalization**: Scales the vector to unit length ($\|\vec{v}\|_2 = 1.0$) so that dot products compute exact cosine similarities:
   $$\hat{v} = \frac{\vec{v}}{\sqrt{\sum_{i=1}^{768} v_i^2}}$$

#### Why It Exists
- **Zero Latency**: Executes in microseconds on local CPU.
- **100% Offline**: Works on airplanes, isolated NAS networks, or air-gapped environments.
- **Zero Cost & No Quotas**: Never throttles or incurs cloud charges.
- **Fault-Tolerant Fallback**: If an API key is missing, network drops, or Google deprecates a model name, the application continues indexing and searching seamlessly.

---

## ⚖️ 3. Reciprocal Rank Fusion (RRF)

Neither pure keyword search nor pure vector search is sufficient on its own:
- **Pure Lexical Search (BM25)** fails when users query synonyms or high-level concepts not explicitly written in the bookmark text.
- **Pure Vector Search** can suffer from "semantic drift" or false positives when looking for specific error codes, author names, or programming languages.

OmniLink merges the ranked candidate lists using **Reciprocal Rank Fusion** with constant $K = 60$:

$$\text{RRF}(d) = \left(\frac{1}{60 + \text{rank}_{\text{FTS}}(d)}\right) + \left(\frac{1}{60 + \text{rank}_{\text{Vector}}(d)}\right)$$

- If an item matches **both** exact keywords and deep semantic embeddings, it receives a score $> 0.032$ and ranks at the very top.
- If an item matches **only** semantically or **only** lexically, it remains in the candidate pool without completely crowding out exact matches.

---

## 🛡️ 4. Resilience & Future-Proofing

### 1. One model per index
Vectors from different models cannot be compared, even when they have the same length. OmniLink stores 768-dimensional vectors for both `gemini-embedding-001` and `term-hash-v1`, so length alone cannot tell them apart. Every search and indexing step therefore checks the model name stored with each vector.

The active model comes from `OMNILINK_EMBEDDING_MODEL`, or the configured provider's default: `gemini-embedding-001` (768 dimensions) for Google and `text-embedding-3-small` for OpenAI. Anthropic has no embedding model. With no embedding model, the active model is `term-hash-v1`. Rows store the model as a profile label: `gemini-embedding-001` for Google, so existing indexes stay valid, and `provider:model` for the others, for example `openai:text-embedding-3-small`. The web server and the MCP process read the same settings.

### 2. Model tagging in SQLite
The `embeddings` table records the model that produced each vector:
```sql
SELECT link_id, model, dimensions, updated_at FROM embeddings;
```

| Situation | What happens |
| --- | --- |
| Search query embedded with model A | Only vectors stored with model A are scored. Full-text search still covers every bookmark. |
| Provider call fails during search | The query falls back to `term-hash-v1` and is scored only against `term-hash-v1` rows. With a neural index, that means results come from full-text search alone. |
| Provider call fails while indexing | Nothing is stored. A bookmark without a vector is retried by the next background run. An edited bookmark that already had one keeps its old vector until its next edit. A run stops after 3 bookmarks in a row fail. |
| Background indexing | Up to 50 bookmarks or 40,000 characters go in one provider call. If a call fails, its bookmarks are retried one at a time, so one bad bookmark does not hold up its batch. After a timeout, batches are half the size until a run finishes without one. |
| The AI quota has less left than a batch needs | Its bookmarks are tried one at a time until one does not fit, then indexing stops. Run it again after the quota resets. |
| A bookmark changes while it is being indexed | The result for the old text is dropped, and the new text is indexed. If the run stops early, the next run does it. |
| Active model changes to a neural model (a key is added or the model changes) | Rows from the old model count as unindexed. Background indexing and `POST /api/ai/embeddings/reindex` re-embed them and replace the old rows. |
| The key is removed | Existing neural vectors are kept, so restoring the key needs no re-index. Search without a key cannot use them and relies on full-text matches. Only bookmarks with no vector get `term-hash-v1` vectors. A bookmark edited while the key is missing is re-embedded with `term-hash-v1`, then upgraded when the key returns. |

`GET /api/ai/embeddings/status` and the MCP `get_repository_stats` tool count a bookmark as indexed only when it has a vector from the active model.

### 3. Graceful degradation
If an embedding model is changed or deprecated:
1. The API failure is caught without crashing the server.
2. Search keeps running on full-text matches and any vectors from the query's model.
3. Lexical search (`links_fts`) continues to cover every bookmark.
4. Once the model configuration changes, the background indexer re-embeds the library.
