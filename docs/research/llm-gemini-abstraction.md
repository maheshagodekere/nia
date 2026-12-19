# Google Gemini Models, Structured Outputs, and Multi-Provider LLM Abstraction

> Research for [issue #4](https://github.com/maheshagodekere/nia/issues/4) — informing Nia's **Bookmark** **Capture** summarization and auto-tagging pipeline.
>
> _Sources verified as of December 2026 against official Google Gemini API docs, SDK references, and framework documentation._

## Executive Summary

1. **Model selection:** Avoid deprecated Gemini 2.5 IDs (`gemini-2.5-flash` and `gemini-2.5-pro` are deprecated and auto-routed to newer models). Default Nia's **Capture** pipeline to **`gemini-3.5-flash-lite`** (\$0.30/1M input, \$2.50/1M output) or **`gemini-3.1-flash-lite`** (\$0.25/1M input, \$1.50/1M output) with `thinking_level: "minimal"` (or `"low"`). Both provide a **1,048,576-token** input context window (fitting multi-hour YouTube transcripts and long articles without chunking). Escalate optionally to **`gemini-3.8-flash`** (`thinking_level: "low"`) only if higher synthesis nuance is needed.
2. **Tier & privacy:** Start on **Paid Tier 1** (unlocked immediately upon linking billing with a \$5 minimum prepay) rather than the Free Tier for personal **Bookmarks** and Telegram notes: Free Tier inputs may be used by Google to improve products, whereas Paid Tier data is not used for training, and single-user **Capture** volume costs pennies per month.
3. **Structured outputs & Tag hygiene:** Use native JSON Schema constrained decoding (`responseMimeType: "application/json"` + `responseJsonSchema` / SDK schema binding) for `{ title, summary, tags, extractionQualityNote }`. Pass existing **Tags** in the prompt (not as a JSON Schema `enum`, which blocks new **Tags** and inflates grammar state-machine complexity) and enforce canonical slug normalization and deduplication in application code.
4. **Partial/preview honesty:** Pass an explicit extraction envelope (`extractionStatus`, `sourceType`, `extractedText`, `metadata`, `userNote`), anchor system instructions strictly to provided input without external recall, keep `temperature` at the Gemini 3+/4 default (`1.0`), and require a non-null `extractionQualityNote` whenever extraction is partial/preview.
5. **Multi-provider abstraction:** Define a narrow local domain interface (`BookmarkSummarizer`) in Nia regardless of stack. Back it with:
   - **TypeScript:** Vercel AI SDK (`ai` + `@ai-sdk/google` using `generateText` + `Output.object`) or `@google/genai` directly behind the adapter.
   - **Python:** Official `google-genai` SDK behind a thin `Protocol` (simplest) or **PydanticAI** (`Agent` with `output_type`) for built-in validation retries and 1-line provider swaps.
   - **Go:** Official `google.golang.org/genai` behind a thin `Summarizer` interface (simplest), or **Genkit Go** (GA) if multi-provider plugin routing is desired out of the box.

---

## 1. Current Google Gemini Models, Pricing, Context Windows, and Rate Limits

### 1.1 Model Lifecycle & Deprecation Warning

In the Gemini Developer API, older Gemini 2.5 models (`gemini-2.5-pro` and `gemini-2.5-flash`) are **deprecated** and removed from new-project selectors; existing API calls automatically route to newer replacements and bill at the replacement's rates:
- `gemini-2.5-flash` routes to `gemini-3.5-flash-lite`
- `gemini-2.5-pro` routes to `gemini-3.8-flash`

Gemini 3+ and Gemini 4 models also replace `thinking_budget` with **`thinking_level`** (`minimal`, `low`, `medium`, `high`, and `xhigh` on select Gemini 4 models). New projects should target current model IDs directly rather than relying on legacy aliases.  
_Sources: [Gemini API Models](https://ai.google.dev/gemini-api/docs/models), [Gemini API Deprecations](https://ai.google.dev/gemini-api/docs/deprecations), [Gemini Thinking](https://ai.google.dev/gemini-api/docs/thinking)._

### 1.2 Active Model Comparison (Paid Tier, per 1M Tokens)

All general-purpose models below share a **1,048,576-token (~1M) input context window** and **65,536-token max output**, which comfortably fits long articles (~3K–15K tokens) and multi-hour YouTube transcripts (~15K–50K tokens) in a single request without chunking. Output token pricing **includes internal thinking tokens**.

| Model | Model ID | Context (In / Out) | Default / Supported `thinking_level` | Input Price (per 1M) | Output Price (per 1M, incl. thinking) | Free Tier? | Best Fit for Nia |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **Gemini 3.1 Flash-Lite** | `gemini-3.1-flash-lite` | 1,048,576 / 65,536 | `minimal` (`minimal`, `low`, `medium`, `high`) | \$0.25 | \$1.50 | Yes (strict caps) | Lowest-cost high-speed **Capture** default |
| **Gemini 3.5 Flash-Lite** | `gemini-3.5-flash-lite` | 1,048,576 / 65,536 | `minimal` (`minimal`, `low`, `medium`, `high`) | \$0.30 | \$2.50 | Yes (strict caps) | **Recommended default** (official successor to 2.5 Flash; fast, strong structured extraction) |
| **Gemini 3.8 Flash** | `gemini-3.8-flash` | 1,048,576 / 65,536 | `medium` (`low`, `medium`, `high`) | \$0.75 intro through Dec 31, 2026 (\$1.50 standard from Jan 1, 2027) | \$3.75 intro through Dec 31, 2026 (\$7.50 standard from Jan 1, 2027) | Yes (baseline caps) | Optional quality upgrade (set `thinking_level: "low"` for latency/cost) |
| **Gemini 4 Hydrogen** | `gemini-4-hydrogen` | 1,048,576 / 65,536 | Configurable up to `xhigh` | \$1.50 | \$7.50 | Yes | General developer workhorse; overkill for routine **Bookmark** summarization |
| **Gemini 3.1 Pro Preview** | `gemini-3.1-pro-preview` | 1,048,576 / 65,536 | Reasoning-oriented | \$2.00 (≤200K; higher >200K) | \$12.00 | Limited/preview caps | Deep reasoning; unnecessary cost & latency for **Capture** |
| **Gemini 4 Carbon** | `gemini-4-carbon` | 1,048,576 / 65,536 | Deep reasoning | \$4.00 | \$20.00 | **No** (Paid only) | Frontier multi-step engineering; not suitable for **Capture** |

_Sources: [Gemini API Models](https://ai.google.dev/gemini-api/docs/models), [Gemini API Pricing](https://ai.google.dev/gemini-api/docs/pricing), [Gemini Thinking](https://ai.google.dev/gemini-api/docs/thinking)._

**Context caching & batch discounts:**
- **Implicit caching** is enabled by default with no storage fees once a repeated prompt prefix meets the minimum token floor (**4,096 tokens** on Gemini 3+/4; **2,048 tokens** on Gemini 2.5), granting up to **90% discount** on Gemini 3/2.5 cached reads and **95% discount** on Gemini 4 cached reads (e.g., \$0.025/1M on `gemini-3.1-flash-lite`, \$0.075/1M on `gemini-4-hydrogen`). Explicit caching (`cachedContents`) is available on Gemini 3/2.5 with prorated storage fees; Gemini 4 supports implicit caching only.
- **Batch API** offers a **50% cost reduction** on eligible async workloads (not needed for interactive single-URL **Capture**, useful if Nia ever runs bulk re-tagging).  
_Sources: [Gemini Context Caching](https://ai.google.dev/gemini-api/docs/caching), [Gemini API Pricing](https://ai.google.dev/gemini-api/docs/pricing)._

**Single-user Nia cost estimate:**  
Assume 200 **Bookmarks**/month averaging 6,000 input tokens (mix of short posts, articles, and long YouTube transcripts) and 400 output tokens (with `thinking_level: "minimal"`):
- Monthly usage: 1.2M input tokens + 0.08M output tokens.
- On **`gemini-3.5-flash-lite`**: 1.2 × \$0.30 + 0.08 × \$2.50 = \$0.36 + \$0.20 = **\$0.56/month**.
- On **`gemini-3.1-flash-lite`**: 1.2 × \$0.25 + 0.08 × \$1.50 = \$0.30 + \$0.12 = **\$0.42/month**.

### 1.3 Latency & Parameter Caveats on Gemini 3.5+ / 4

- **`thinking_level` drives latency and output billing:** `gemini-3.5-flash-lite` and `gemini-3.1-flash-lite` default to `minimal`, avoiding reasoning overhead and keeping summarization latency low. `gemini-3.8-flash` defaults to `medium`, so explicitly set `thinking_level: "low"` if using it for **Capture**.
- **Sampling parameters:** Google recommends keeping `temperature` at `1.0` on Gemini 3/4 reasoning models. On `gemini-3.5-flash-lite`, custom `temperature`, `top-K`, and `top-P` are ignored, and passing `frequency_penalty` or `presence_penalty` **returns an API error**. Do not hardcode `temperature: 0` or penalties in a Gemini 3.5+ adapter.
- **Conversation storage:** Keep stateful server-side storage disabled (`store=false` where applicable), as `store=true` adds multi-second latency overhead.  
_Sources: [Gemini Thinking](https://ai.google.dev/gemini-api/docs/thinking), [Gemini API Models](https://ai.google.dev/gemini-api/docs/models)._

### 1.4 Free Tier vs. Paid Tier Rate Limits & Privacy

Gemini enforces rate limits per project across three dimensions — **RPM** (Requests Per Minute), **TPM** (Tokens Per Minute), and **RPD** (Requests Per Day, resetting at midnight Pacific Time) — plus rolling spend protection on paid tiers. Exceeding any limit returns **`429 RESOURCE_EXHAUSTED`**. Exact per-model numbers are managed dynamically per project in the [Google AI Studio Rate Limits Dashboard](https://aistudio.google.com/rate-limit) rather than a single static global table.

| Dimension | Free Tier | Paid Tier 1 | Paid Tier 2 / 3 |
| :--- | :--- | :--- | :--- |
| **Activation** | Eligible countries, no billing card required | Instant upon linking billing account (\$5 min prepay) | Cumulative spend thresholds (\$250+ / \$1,000+) |
| **Rate limits (RPM / TPM / RPD)** | Strict prototyping caps (e.g., ~5–15 RPM and low daily RPD caps; preview models tighter) | High production RPM/TPM; suitable for bursty personal **Capture** (e.g., forwarding 10 URLs at once) | Higher production ceilings |
| **Spend guardrails** | N/A (\$0) | \$10 per rolling 10-minute window; \$250 monthly tier cap | \$200 per rolling 10-minute window; higher monthly cap |
| **Data privacy** | **Prompts/outputs may be used by Google to improve products and models** | **Data is NOT used to train or improve Google products** | **Data is NOT used to train or improve Google products** |
| **Features** | No explicit caching or Batch API; restricted frontier models | Full access (caching, Batch API, all models) | Full access |

_Sources: [Gemini API Rate Limits](https://ai.google.dev/gemini-api/docs/rate-limits), [Gemini API Pricing](https://ai.google.dev/gemini-api/docs/pricing), [Google AI Studio Rate Limit Dashboard](https://aistudio.google.com/rate-limit)._

**Takeaway for Nia:** Use the Free Tier only for throwaway dev tests with public URLs. For real personal **Bookmarks** and Telegram notes, switch to **Paid Tier 1** immediately: privacy is protected, bursts won't trip tight RPD/RPM limits, and cost stays under \$1/month.

---

## 2. Official Gemini Structured Outputs & Non-Sprawling Tag Generation

### 2.1 `responseJsonSchema` vs. `responseSchema`

Gemini enforces structured outputs via constrained decoding when `responseMimeType` is set to `"application/json"` alongside one of two **mutually exclusive** schema parameters:

- **`responseJsonSchema`**: Accepts standard **JSON Schema** (`json-schema.org`), including `anyOf`, `$ref`/`$defs`, `minimum`/`maximum`, `additionalProperties`, `type: "null"`, and `prefixItems`. Works directly with Pydantic (`model_json_schema()`) and Zod (`z.toJSONSchema()` / `.toJSONSchema()`).
- **`responseSchema`**: Accepts Gemini's native OpenAPI 3.0 subset (`Schema` struct/dict) or SDK-converted schema classes (e.g., Pydantic `BaseModel` in Python).

Modern Gemini models (2.5+) preserve **implicit property ordering** matching the key order declared in your schema.  
_Sources: [Gemini Structured Output](https://ai.google.dev/gemini-api/docs/structured-output), [Google Developers Blog — Improved Structured Outputs](https://blog.google/technology/developers/)._

### 2.2 Enforced Keywords vs. Server-Side Limitations

Gemini compiles the schema into an internal finite-state machine for constrained decoding. Knowing what the server enforces versus ignores avoids subtle bugs and `400 INVALID_ARGUMENT` rejections:

- **Enforced in decoding:** object `properties` & `required`, `type` (including `"null"`), `enum`, `anyOf` (note: `oneOf` behaves like `anyOf`; do not place `anyOf`/`oneOf` alongside a sibling `type`), `additionalProperties`, numeric `minimum`/`maximum`, and array **`minItems` / `maxItems`**.
- **Unsupported / ignored by server:** `minLength`, `maxLength`, `minProperties`, `maxProperties`, `allOf`. Enforce string lengths and slug formats via field `description` + client-side validation.
- **Schema complexity & token cost:** The schema counts toward input tokens. Optional fields, long property names, deep nesting, and large `enum` arrays multiply state-machine branching and can trigger `400 INVALID_ARGUMENT`. Prefer flat objects, `required` properties with nullable types (`["string", "null"]`) instead of optional keys, and concise descriptions.  
_Source: [Gemini Structured Output](https://ai.google.dev/gemini-api/docs/structured-output)._

### 2.3 Recommended Output Schema for Nia's Capture Pipeline

```json
{
  "type": "object",
  "properties": {
    "title": {
      "type": "string",
      "description": "Concise, accurate title for the Bookmark derived strictly from the provided source title and content."
    },
    "summary": {
      "type": "string",
      "description": "Concise summary grounded exclusively in the provided text. Scale length to available content (1-2 sentences for sparse previews; 3-5 sentences or tight bullets for full articles/transcripts)."
    },
    "tags": {
      "type": "array",
      "items": { "type": "string" },
      "minItems": 1,
      "maxItems": 5,
      "description": "1 to 5 lowercase kebab-case Tags. Strongly prefer exact matches from the user's existing Tag vocabulary; mint a new Tag only when no existing Tag fits."
    },
    "extractionQualityNote": {
      "type": ["string", "null"],
      "description": "Null when extractionStatus is 'full'. When 'partial' or 'preview_only', a brief 1-sentence disclosure of what was missing (e.g., paywalled body, caption-only)."
    }
  },
  "required": ["title", "summary", "tags", "extractionQualityNote"],
  "additionalProperties": false
}
```

### 2.4 Official SDK Examples (TypeScript, Python, Go)

**TypeScript (`@google/genai` + Zod v4):**
```ts
import { GoogleGenAI } from "@google/genai";
import { z } from "zod";

const ai = new GoogleGenAI(); // reads GEMINI_API_KEY

const CaptureOutputSchema = z.object({
  title: z.string(),
  summary: z.string(),
  tags: z.array(z.string()).min(1).max(5),
  extractionQualityNote: z.string().nullable(),
});

const response = await ai.models.generateContent({
  model: "gemini-3.5-flash-lite",
  contents: prompt,
  config: {
    systemInstruction,
    responseMimeType: "application/json",
    responseJsonSchema: z.toJSONSchema(CaptureOutputSchema),
    thinkingConfig: { thinkingLevel: "minimal" },
  },
});

const parsed = CaptureOutputSchema.parse(JSON.parse(response.text!));
```
_Sources: [googleapis/js-genai](https://github.com/googleapis/js-genai), [Gemini Structured Output](https://ai.google.dev/gemini-api/docs/structured-output)._

**Python (`google-genai` + Pydantic):**
```python
from google import genai
from google.genai import types
from pydantic import BaseModel, Field

class CaptureOutput(BaseModel):
    title: str
    summary: str
    tags: list[str] = Field(min_length=1, max_length=5)
    extraction_quality_note: str | None

client = genai.Client()  # reads GEMINI_API_KEY

response = client.models.generate_content(
    model="gemini-3.5-flash-lite",
    contents=prompt,
    config=types.GenerateContentConfig(
        system_instruction=system_instruction,
        response_mime_type="application/json",
        response_json_schema=CaptureOutput.model_json_schema(),
        thinking_config=types.ThinkingConfig(thinking_level="minimal"),
    ),
)

parsed = CaptureOutput.model_validate_json(response.text)
```
_Sources: [googleapis/python-genai](https://github.com/googleapis/python-genai), [Gemini Structured Output](https://ai.google.dev/gemini-api/docs/structured-output)._

**Go (`google.golang.org/genai`):**
```go
// Use ResponseJsonSchema (any) for full JSON Schema features like nullable types,
// or ResponseSchema (*genai.Schema) for the native OpenAPI subset.
config := &genai.GenerateContentConfig{
    SystemInstruction:  genai.NewContentFromText(systemInstruction, genai.RoleUser),
    ResponseMIMEType:   "application/json",
    ResponseJsonSchema: captureJSONSchemaMap, // mutually exclusive with ResponseSchema
}

resp, err := client.Models.GenerateContent(
    ctx,
    "gemini-3.5-flash-lite",
    genai.Text(prompt),
    config,
)
```
_Sources: [pkg.go.dev/google.golang.org/genai](https://pkg.go.dev/google.golang.org/genai), [googleapis/go-genai](https://github.com/googleapis/go-genai)._

### 2.5 Preventing Tag Sprawl While Allowing Organic Growth

A common mistake is injecting the user's existing **Tags** into a JSON Schema `enum` constraint. **Do not do this** for Nia:
1. An `enum` strictly forbids minting a legitimately new **Tag** when the user saves a **Bookmark** in a brand-new subject area.
2. Large dynamic `enum` lists expand the server-side constrained-decoding grammar, increasing token cost and risking `400 INVALID_ARGUMENT` rejections as the user's vocabulary grows ([Gemini Structured Output](https://ai.google.dev/gemini-api/docs/structured-output)).

**Recommended hybrid pattern (Prompt Vocabulary + Deterministic Post-Processing):**
1. **Inject the existing Tag vocabulary in the prompt** (not the schema) as a compact, sorted list (e.g., ordered by usage count or alphabetically). For a single-user personal assistant, even 200–500 **Tags** take only ~400–1,200 tokens — negligible inside a 1M context window. Place static system instructions + existing **Tag** list at the start of the prompt prefix so frequent captures can benefit from implicit caching if the prefix ever crosses 4,096 tokens.
2. **State explicit reuse precedence in `systemInstruction`:**
   - Reuse existing **Tags** verbatim whenever an existing **Tag** reasonably covers the concept (e.g., if `machine-learning` exists, do **not** mint `ml` or `ai-ml`).
   - Mint a new **Tag** only if a core subject of the **Bookmark** has no reasonable match in the existing list.
   - Follow a strict naming convention: lowercase kebab-case, singular/canonical nouns (e.g., `system-design`, `rust`, `personal-finance`), max 3 words, no `#` prefix.
   - Emit 1–5 **Tags** (fewer when the source is sparse).
3. **Optionally add 2–3 concise few-shot examples** demonstrating reuse over synonym creation (explicitly recommended by [Gemini Prompting Strategies](https://ai.google.dev/gemini-api/docs/prompting-strategies) to steer classification behavior).
4. **Normalize deterministically in application code after JSON parsing:** trim, lowercase, replace spaces/underscores with `-`, strip `#`/punctuation, deduplicate, and enforce the 1–5 cap. Optionally map trivial plural/singular collisions (`databases` → existing `database`) before persisting.

---

## 3. Handling Sparse Partial/Preview Inputs Honestly

In Nia's **Capture** lifecycle, many URLs yield only partial or preview data: paywalled articles (title + meta description + lead paragraph), Instagram posts/reels (caption + handle + user's accompanying Telegram message), or JS-heavy/blocked pages (URL + `<title>` only). Left unguided, LLMs routinely "fill in" missing article bodies from training memory or URL slugs.

### 3.1 Input Envelope Pattern

Always pass structured extraction metadata alongside the raw text so the model has explicit visibility into completeness:

```xml
<capture_input>
  <url>https://example.com/article</url>
  <source_type>web_article</source_type>
  <extraction_status>partial</extraction_status>
  <extraction_reason>Paywall detected after first 2 paragraphs</extraction_reason>
  <page_title>...</page_title>
  <page_description>...</page_description>
  <user_note>User's Telegram caption/note (if any)</user_note>
  <extracted_text>
    ...only what was actually fetched...
  </extracted_text>
</capture_input>
```

### 3.2 Grounding & Anti-Hallucination Constraints

Per [Gemini Prompting Strategies](https://ai.google.dev/gemini-api/docs/prompting-strategies):
1. **Strict context boundary in `systemInstruction`:** Explicitly command the model to summarize *only* facts present inside `<capture_input>`, never extrapolate beyond the excerpt, and never draw on external or training-data knowledge about the URL, author, or referenced work.
2. **Keep Google Search Grounding disabled** during **Bookmark** summarization so the model cannot silently fetch external commentary and blur what was actually captured.
3. **Proportional summary length:** Explicitly permit and require short summaries (1–2 sentences) when `extraction_status` is `partial` or `preview_only`. Asking for a fixed "5 bullet takeaways" pressures the model into fabricating padding when only a 2-sentence Instagram caption exists.
4. **Separate source claims from `<user_note>`:** Instruct the model that `<user_note>` reflects why the user saved the **Bookmark**; incorporate its context if helpful for **Tags** or framing, but never attribute the user's note as a claim made by the source author.
5. **Mandatory honesty field (`extractionQualityNote`):** Requiring `extractionQualityNote` to be `null` when `extraction_status == "full"` and a concise 1-sentence disclosure when `partial` or `preview_only` (e.g., `"Summarized from paywalled preview and meta description only; full article text was unavailable."`) turns honesty into a first-class schema contract that surfaces cleanly in the **Tag Dashboard**.
6. **Minimum-viable fallback:** When `<extracted_text>` is empty and only URL + title/note exist, instruct the model to state plainly that only the title/note was captured and assign 1–2 conservative **Tags** (rather than guessing deep technical **Tags**).

---

## 4. Provider-Agnostic LLM Abstraction Across TypeScript, Python, and Go

Nia's v1 requirement is narrow and clear: call one LLM operation (`SummarizeAndTag`) starting with Google Gemini via `GEMINI_API_KEY`, while keeping swapping or adding OpenAI, Anthropic, or local models trivial later.

### 4.1 Architectural Invariant: Own a Narrow Domain Interface

Regardless of language or library, keep Nia's **Bookmark** **Capture** pipeline dependent **only** on a tiny local interface — never let SDK types (`GenerateContentResponse`, `ModelMessage`, etc.) leak into domain or persistence code:

```text
CaptureService ──► BookmarkSummarizer (local interface)
                        │
                        ├── GeminiSummarizer (v1)
                        ├── OpenAISummarizer / AnthropicSummarizer (future)
                        └── FakeSummarizer (deterministic unit tests)
```

With this seam in place, the choice below is purely *how to implement the adapter(s) behind `BookmarkSummarizer`*.

### 4.2 Option-by-Option Comparison

| Approach | Languages | Gemini Support & Structured Output | Swapping to OpenAI / Anthropic | Lock-in & Maintenance | Best Fit |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **1. Thin local adapter over official SDKs** (`@google/genai`, `google-genai`, `google.golang.org/genai`) | TS, Python, Go | **100% native**: first-day support for `responseJsonSchema`, `thinking_level`, implicit cache stats, exact errors. | Write a second ~60-LOC adapter using official `openai` / `anthropic` SDK behind the same local interface. | **Lowest lock-in**, smallest dependency tree, zero wrapper bugs. | Best default for **Go** and **Python**, and strong in **TS** when v1 only has 1 LLM call. |
| **2. Gemini OpenAI-compatibility endpoint** (`generativelanguage.googleapis.com/v1beta/openai/`) | TS, Python, Go (via OpenAI SDK) | Supports `response_format` JSON schema / Pydantic `.parse()`. **Caveat:** lags native Gemini features (`thinking_level` nuances, complex schema edge cases). | Trivial swap to OpenAI/OpenRouter/Ollama via `base_url` + `api_key`; **does not** natively cover Anthropic without a proxy. | Low dependency weight, but couples Gemini calls to a compatibility translation layer. | Only useful if you already standardize strictly on OpenAI-compatible endpoints and don't need Gemini-native config. |
| **3. Vercel AI SDK** (`ai` + `@ai-sdk/google`) | **TypeScript** | First-class via `generateText({ model: google(...), output: Output.object({ schema }) })` with Zod + `providerOptions.google` escape hatch. | **1-line swap** to `@ai-sdk/openai` or `@ai-sdk/anthropic` with identical `Output.object` contract. | Moderate (MIT, very active ecosystem); isolates provider schema quirks cleanly. | **Top library pick for TypeScript** (especially if Nia grows more **Capabilities**, tool calling, or streaming later). |
| **4. PydanticAI** (`pydantic-ai`) | **Python** | First-class via `Agent('google:gemini-3.5-flash-lite', output_type=CaptureOutput)` using `GoogleModel` with automatic Pydantic validation & retries. | **1-line swap** (`openai:...`, `anthropic:...`) keeping identical Pydantic `output_type`. | Moderate (MIT, Pydantic team); brings agent abstractions slightly heavier than a single call. | **Top library pick for Python** if Nia wants built-in validation retries and anticipates future agentic **Capabilities**. |
| **5. LiteLLM** (`litellm` SDK or Proxy) | **Python** (Proxy: any language via HTTP) | Uses `model="gemini/gemini-3.5-flash-lite"` + `response_format=PydanticModel` (or `instructor` on top). | String-prefix swap across 100+ providers (`openai/...`, `anthropic/...`). | **Heavier** dependency footprint & occasional provider-translation quirks; running a standalone Proxy server is operational overkill for a single-user v1 app. | Better for multi-tenant gateways/cost-routing than a single-user personal assistant. |
| **6. Firebase Genkit** (`genkit` + `google-genai` / `googleai`) | **TS (GA)**, **Go (GA)**, **Python (Beta)** | Unified `ai.generate` / `genkit.Generate` with Zod (TS), Go structs (`ai.WithOutputType`), and Pydantic (Python); official `@genkit-ai/anthropic` & `@genkit-ai/compat-oai` / Go equivalents. | Swap model ref + register provider plugin (`googleai`, `openai`, `anthropic`, `ollama`). | Heavier framework footprint than a thin adapter; Go support is uniquely mature (GA), Python is still Beta. | Worth considering **only in Go** if you want a batteries-included multi-provider + local Dev UI framework; otherwise heavier than needed for v1. |

_Sources: [googleapis/js-genai](https://github.com/googleapis/js-genai), [googleapis/python-genai](https://github.com/googleapis/python-genai), [pkg.go.dev/google.golang.org/genai](https://pkg.go.dev/google.golang.org/genai), [Gemini OpenAI Compatibility](https://ai.google.dev/gemini-api/docs/openai), [Vercel AI SDK Structured Data](https://ai-sdk.dev/docs/ai-sdk-core/generating-structured-data), [Vercel AI SDK Google Provider](https://ai-sdk.dev/providers/ai-sdk-providers/google-generative-ai), [PydanticAI Google Models](https://ai.pydantic.dev/models/google/), [PydanticAI Output](https://ai.pydantic.dev/output/), [LiteLLM Gemini Provider](https://docs.litellm.ai/docs/providers/gemini), [LiteLLM Structured Outputs](https://docs.litellm.ai/docs/completion/json_mode), [Genkit Models & Plugins](https://genkit.dev/docs/models/), [Genkit Google GenAI Plugin](https://genkit.dev/docs/plugins/google-genai/)._

### 4.3 Concrete Recommendations by Candidate Stack

- **If Nia is built in TypeScript:** Wrap **Vercel AI SDK** (`ai` + `@ai-sdk/google` using `generateText` + `Output.object({ schema })`) inside a local `BookmarkSummarizer` interface. Swapping to OpenAI or Anthropic later is a one-line provider package swap, Zod schemas work end-to-end, and `providerOptions.google` exposes Gemini-specific `thinkingConfig`. (If minimizing dependencies is preferred over instant swap, `@google/genai` directly behind `BookmarkSummarizer` is equally clean.)
- **If Nia is built in Python:** Start with **`google-genai` + Pydantic** behind a thin `BookmarkSummarizer` `Protocol` for v1 simplicity and exact control over `response_json_schema` and `thinking_level` — OR choose **PydanticAI** if Nia expects to add multi-step agentic **Capabilities** and wants automatic schema-validation retries plus 1-line model swaps immediately. Skip LiteLLM Proxy for a single-user deployment.
- **If Nia is built in Go:** Use **`google.golang.org/genai`** directly behind a thin `BookmarkSummarizer` Go interface. Go's official SDKs (`google.golang.org/genai`, `github.com/openai/openai-go`, `github.com/anthropics/anthropic-sdk-go`) are lightweight, idiomatic, and give full control with zero framework lock-in. Consider **Genkit Go** (GA) only if you explicitly want Genkit's unified provider plugin layer and local developer UI.

---

## Primary Sources

- Google Gemini API — Models: https://ai.google.dev/gemini-api/docs/models
- Google Gemini API — Pricing: https://ai.google.dev/gemini-api/docs/pricing
- Google Gemini API — Rate Limits: https://ai.google.dev/gemini-api/docs/rate-limits
- Google AI Studio — Live Project Rate Limits: https://aistudio.google.com/rate-limit
- Google Gemini API — Deprecations: https://ai.google.dev/gemini-api/docs/deprecations
- Google Gemini API — Thinking (`thinking_level`): https://ai.google.dev/gemini-api/docs/thinking
- Google Gemini API — Structured Output (`responseSchema` / `responseJsonSchema`): https://ai.google.dev/gemini-api/docs/structured-output
- Google Gemini API — Context Caching: https://ai.google.dev/gemini-api/docs/caching
- Google Gemini API — Prompting Strategies: https://ai.google.dev/gemini-api/docs/prompting-strategies
- Google Gemini API — OpenAI Compatibility: https://ai.google.dev/gemini-api/docs/openai
- Official Google Gen AI SDKs:
  - TypeScript/JS (`@google/genai`): https://github.com/googleapis/js-genai
  - Python (`google-genai`): https://github.com/googleapis/python-genai
  - Go (`google.golang.org/genai`): https://pkg.go.dev/google.golang.org/genai / https://github.com/googleapis/go-genai
- Vercel AI SDK — Structured Data & Google Provider: https://ai-sdk.dev/docs/ai-sdk-core/generating-structured-data, https://ai-sdk.dev/providers/ai-sdk-providers/google-generative-ai
- PydanticAI — Google Models & Structured Output: https://ai.pydantic.dev/models/google/, https://ai.pydantic.dev/output/
- LiteLLM — Gemini Provider & Structured Outputs: https://docs.litellm.ai/docs/providers/gemini, https://docs.litellm.ai/docs/completion/json_mode
- Firebase Genkit — Models, Plugins & Google GenAI: https://genkit.dev/docs/models/, https://genkit.dev/docs/plugins/google-genai/
