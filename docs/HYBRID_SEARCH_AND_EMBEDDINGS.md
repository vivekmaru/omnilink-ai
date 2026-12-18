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
| **`gemini-3.7-flash`** | **Generative LLM** | Yes (Transformer) | Yes | Reads web pages, writes TL;DR summaries, extracts key takeaways, and synthesizes answers in *Ask Repository*. |
| **`gemini-embedding-001`** | **Embedding Model** | Yes (Encoder) | Yes | Converts text into 768-dimensional mathematical coordinates for deep conceptual similarity. |
| **`term-hash-v1`** | **Deterministic Algorithm** | **No** (Local Math) | **No** (0ms) | Generates local 768-dimensional normalized frequency vectors for offline environments and API failure recovery. |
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

### 1. One Model per Comparison
OmniLink stores all vectors at **768 dimensions**, but a shared size does not make vectors comparable. A `term-hash-v1` vector and a `gemini-embedding-001` vector live in unrelated spaces, and so do vectors from two different neural models. Comparing them produces similarity scores that look plausible and mean nothing.

So semantic search only scores stored vectors whose `model` and `dimensions` match the query vector. If the query falls back to `term-hash-v1` (no key, or a failed Gemini call), it is compared with hash vectors only. Bookmarks whose vector came from another model are skipped by semantic search, and keyword search still finds them.

### 2. Versioned Model Tagging in SQLite
The `embeddings` table records the model that actually produced each vector:
```sql
SELECT link_id, model, dimensions, updated_at FROM embeddings;
```
- Rows indexed with `gemini-embedding-001` are neural vectors.
- Rows indexed with `term-hash-v1` are offline fallbacks, including vectors made when a Gemini call failed.
- `GET /api/ai/embeddings/status` reports `indexed` (current model), `stale` (another model) and `unindexed` (no vector), plus a count per model.
- When background indexing runs with a Gemini key, vectors from any other model are re-embedded with the current model. Missing vectors are filled first. After three Gemini failures in a row, the run stops calling Gemini: missing vectors are filled with the offline fallback and stale ones wait for the next run.
- Without a key, background indexing only fills missing vectors. It never replaces a neural vector with a hash vector.
- Versions before this change could label a fallback hash vector as `gemini-embedding-001`. Background indexing finds those rows (they are exactly reproducible from their stored text) and relabels them, so they are refreshed like any other stale vector.

### 3. Graceful Degradation Strategy
If Google changes or deprecates an embedding model in the future:
1. The API failure is caught in `try/catch` without crashing server threads.
2. The indexer falls back to `term-hash-v1`.
3. Lexical search (`links_fts`) continues operating with 100% availability.
4. Vectors made by the fallback are labelled `term-hash-v1`, so searches never compare them with neural vectors.
5. Once the model works again, the background indexer re-embeds the fallback vectors automatically.
