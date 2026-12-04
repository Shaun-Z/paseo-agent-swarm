// Keep this text byte-identical to templates/swarm-knowledge/models.yaml.
export const MODEL_GUIDE_BASELINE = `version: 3
staleAfterDays: 90
entries:
  - modelId: claude-opus-5-5
    vendor: Anthropic
    strengths:
      - coding
      - tool-use
      - multimodal
      - math-reasoning
    weaknesses:
      - low-latency
    notes: $4/$20 per MTok; 106 tok/s (medium). Cost tiers use output price; speed tiers use throughput, not time to answer.
    sources:
      - title: Anthropic models overview
        url: https://platform.claude.com/docs/en/models/overview
      - title: "Artificial Analysis: Opus 5.5"
        url: https://artificialanalysis.ai/models/claude-opus-5-5
      - title: AA speed methodology
        url: https://artificialanalysis.ai/methodology/performance-benchmarking
    verifiedAt: 2026-12-03
    contextWindowTokens:
      value: 1000000
      basis: cited
      sourceIndexes:
        - 0
    costTier:
      value: 4
      basis: inferred
      sourceIndexes:
        - 0
    speedTier:
      value: 3
      basis: inferred
      sourceIndexes:
        - 1
        - 2
    routes:
      - provider: claude
        model: claude-opus-5-5
  - modelId: claude-sonnet-5-5
    vendor: Anthropic
    strengths:
      - coding
      - tool-use
    weaknesses:
      - low-latency
    notes: $2/$10; 137 tok/s (high). Strength evidence is weak. Latency weakness is at max effort.
    sources:
      - title: Anthropic models overview
        url: https://platform.claude.com/docs/en/models/overview
      - title: "Artificial Analysis: Sonnet 5.5"
        url: https://artificialanalysis.ai/models/claude-sonnet-5-5
      - title: AA speed methodology
        url: https://artificialanalysis.ai/methodology/performance-benchmarking
    verifiedAt: 2026-12-03
    contextWindowTokens:
      value: 1000000
      basis: cited
      sourceIndexes:
        - 0
    costTier:
      value: 3
      basis: inferred
      sourceIndexes:
        - 0
    speedTier:
      value: 4
      basis: inferred
      sourceIndexes:
        - 1
        - 2
    routes:
      - provider: claude
        model: claude-sonnet-5-5
  - modelId: claude-haiku-5-5
    vendor: Anthropic
    strengths:
      - low-latency
    weaknesses:
      - math-reasoning
      - coding
    notes: From $0.10/$0.50, long context costs more; 215 tok/s (medium).
    sources:
      - title: Anthropic models overview
        url: https://platform.claude.com/docs/en/models/overview
      - title: "Artificial Analysis: Haiku 5.5"
        url: https://artificialanalysis.ai/models/claude-haiku-5-5
      - title: AA speed methodology
        url: https://artificialanalysis.ai/methodology/performance-benchmarking
    verifiedAt: 2026-12-03
    contextWindowTokens:
      value: 1000000
      basis: cited
      sourceIndexes:
        - 0
    costTier:
      value: 1
      basis: inferred
      sourceIndexes:
        - 0
    speedTier:
      value: 5
      basis: inferred
      sourceIndexes:
        - 1
        - 2
    routes:
      - provider: claude
        model: claude-haiku-5-5
  - modelId: claude-fable-5-2
    vendor: Anthropic
    strengths:
      - math-reasoning
      - tool-use
      - research-synthesis
      - planning
    weaknesses:
      - low-latency
    notes: $8/$40; 109 tok/s.
    sources:
      - title: Anthropic models overview
        url: https://platform.claude.com/docs/en/models/overview
      - title: "Artificial Analysis: Fable 5.2"
        url: https://artificialanalysis.ai/models/claude-fable-5-2
      - title: AA speed methodology
        url: https://artificialanalysis.ai/methodology/performance-benchmarking
    verifiedAt: 2026-12-03
    contextWindowTokens:
      value: 1000000
      basis: cited
      sourceIndexes:
        - 0
    costTier:
      value: 5
      basis: inferred
      sourceIndexes:
        - 0
    speedTier:
      value: 3
      basis: inferred
      sourceIndexes:
        - 1
        - 2
    routes:
      - provider: claude
        model: claude-fable-5-2
  - modelId: claude-opus-5
    vendor: Anthropic
    strengths:
      - multimodal
      - math-reasoning
    weaknesses:
      - fact-checking
      - coding
    notes: $5/$25; 77 tok/s.
    sources:
      - title: Anthropic models overview
        url: https://platform.claude.com/docs/en/models/overview
      - title: "Artificial Analysis: Opus 5"
        url: https://artificialanalysis.ai/models/claude-opus-5
      - title: AA speed methodology
        url: https://artificialanalysis.ai/methodology/performance-benchmarking
    verifiedAt: 2026-12-03
    contextWindowTokens:
      value: 1000000
      basis: cited
      sourceIndexes:
        - 0
    costTier:
      value: 4
      basis: inferred
      sourceIndexes:
        - 0
    speedTier:
      value: 2
      basis: inferred
      sourceIndexes:
        - 1
        - 2
    routes:
      - provider: claude
        model: claude-opus-5
  - modelId: claude-fable-5-1
    vendor: Anthropic
    strengths:
      - coding
      - long-context
      - math-reasoning
    weaknesses:
      - fact-checking
      - low-latency
    notes: $10/$50; 85 tok/s.
    sources:
      - title: Anthropic models overview
        url: https://platform.claude.com/docs/en/models/overview
      - title: "Artificial Analysis: Fable 5.1"
        url: https://artificialanalysis.ai/models/claude-fable-5-1
      - title: AA speed methodology
        url: https://artificialanalysis.ai/methodology/performance-benchmarking
    verifiedAt: 2026-12-03
    contextWindowTokens:
      value: 1000000
      basis: cited
      sourceIndexes:
        - 0
    costTier:
      value: 5
      basis: inferred
      sourceIndexes:
        - 0
    speedTier:
      value: 3
      basis: inferred
      sourceIndexes:
        - 1
        - 2
    routes:
      - provider: claude
        model: claude-fable-5-1
  - modelId: claude-fable-5
    vendor: Anthropic
    strengths:
      - tool-use
      - coding
      - long-context
    weaknesses:
      - math-reasoning
    notes: $10/$50; 81 tok/s.
    sources:
      - title: Anthropic models overview
        url: https://platform.claude.com/docs/en/models/overview
      - title: "Artificial Analysis: Fable 5"
        url: https://artificialanalysis.ai/models/claude-fable-5
      - title: AA speed methodology
        url: https://artificialanalysis.ai/methodology/performance-benchmarking
    verifiedAt: 2026-12-03
    contextWindowTokens:
      value: 1000000
      basis: cited
      sourceIndexes:
        - 0
    costTier:
      value: 5
      basis: inferred
      sourceIndexes:
        - 0
    speedTier:
      value: 3
      basis: inferred
      sourceIndexes:
        - 1
        - 2
    routes:
      - provider: claude
        model: claude-fable-5
  - modelId: claude-opus-4-8
    vendor: Anthropic
    strengths:
      - tool-use
      - coding
      - long-context
    weaknesses:
      - math-reasoning
    notes: $5/$25; 78 tok/s.
    sources:
      - title: Anthropic models overview
        url: https://platform.claude.com/docs/en/models/overview
      - title: "Artificial Analysis: Opus 4.8"
        url: https://artificialanalysis.ai/models/claude-opus-4-8
      - title: AA speed methodology
        url: https://artificialanalysis.ai/methodology/performance-benchmarking
    verifiedAt: 2026-12-03
    contextWindowTokens:
      value: 1000000
      basis: cited
      sourceIndexes:
        - 0
    costTier:
      value: 4
      basis: inferred
      sourceIndexes:
        - 0
    speedTier:
      value: 2
      basis: inferred
      sourceIndexes:
        - 1
        - 2
    routes:
      - provider: claude
        model: claude-opus-4-8
  - modelId: claude-opus-4-8[1m]
    vendor: Anthropic
    strengths:
      - tool-use
      - coding
      - long-context
    weaknesses:
      - math-reasoning
    notes: Base-model evidence ($5/$25; 78 tok/s); [1m]-specific price and limits unknown.
    sources:
      - title: Anthropic models overview
        url: https://platform.claude.com/docs/en/models/overview
      - title: "Artificial Analysis: Opus 4.8"
        url: https://artificialanalysis.ai/models/claude-opus-4-8
      - title: AA speed methodology
        url: https://artificialanalysis.ai/methodology/performance-benchmarking
    verifiedAt: 2026-12-03
    contextWindowTokens:
      value: 1000000
      basis: cited
      sourceIndexes:
        - 0
    costTier:
      value: 4
      basis: inferred
      sourceIndexes:
        - 0
    speedTier:
      value: 2
      basis: inferred
      sourceIndexes:
        - 1
        - 2
    routes:
      - provider: claude
        model: claude-opus-4-8[1m]
  - modelId: claude-opus-4-7
    vendor: Anthropic
    strengths:
      - tool-use
      - coding
      - long-context
    weaknesses:
      - math-reasoning
    notes: "$5/$25; 80 tok/s max, 71 non-reasoning: borderline speed tier."
    sources:
      - title: Anthropic models overview
        url: https://platform.claude.com/docs/en/models/overview
      - title: "Artificial Analysis: Opus 4.7"
        url: https://artificialanalysis.ai/models/claude-opus-4-7
      - title: AA speed methodology
        url: https://artificialanalysis.ai/methodology/performance-benchmarking
    verifiedAt: 2026-12-03
    contextWindowTokens:
      value: 1000000
      basis: cited
      sourceIndexes:
        - 0
    costTier:
      value: 4
      basis: inferred
      sourceIndexes:
        - 0
    speedTier:
      value: 3
      basis: inferred
      sourceIndexes:
        - 1
        - 2
    routes:
      - provider: claude
        model: claude-opus-4-7
  - modelId: claude-opus-4-7[1m]
    vendor: Anthropic
    strengths:
      - tool-use
      - coding
      - long-context
    weaknesses:
      - math-reasoning
    notes: Base-model evidence; speed borderline; [1m]-specific price and limits unknown.
    sources:
      - title: Anthropic models overview
        url: https://platform.claude.com/docs/en/models/overview
      - title: "Artificial Analysis: Opus 4.7"
        url: https://artificialanalysis.ai/models/claude-opus-4-7
      - title: AA speed methodology
        url: https://artificialanalysis.ai/methodology/performance-benchmarking
    verifiedAt: 2026-12-03
    contextWindowTokens:
      value: 1000000
      basis: cited
      sourceIndexes:
        - 0
    costTier:
      value: 4
      basis: inferred
      sourceIndexes:
        - 0
    speedTier:
      value: 3
      basis: inferred
      sourceIndexes:
        - 1
        - 2
    routes:
      - provider: claude
        model: claude-opus-4-7[1m]
  - modelId: claude-opus-4-6
    vendor: Anthropic
    strengths:
      - tool-use
      - long-context
    weaknesses:
      - math-reasoning
    notes: $5/$25; 49 tok/s.
    sources:
      - title: Anthropic models overview
        url: https://platform.claude.com/docs/en/models/overview
      - title: "Artificial Analysis: Opus 4.6"
        url: https://artificialanalysis.ai/models/claude-opus-4-6
      - title: AA speed methodology
        url: https://artificialanalysis.ai/methodology/performance-benchmarking
    verifiedAt: 2026-12-03
    contextWindowTokens:
      value: 1000000
      basis: cited
      sourceIndexes:
        - 0
    costTier:
      value: 4
      basis: inferred
      sourceIndexes:
        - 0
    speedTier:
      value: 1
      basis: inferred
      sourceIndexes:
        - 1
        - 2
    routes:
      - provider: claude
        model: claude-opus-4-6
  - modelId: claude-opus-4-6[1m]
    vendor: Anthropic
    strengths:
      - tool-use
      - long-context
    weaknesses:
      - math-reasoning
    notes: Base-model evidence; [1m]-specific price and limits unknown.
    sources:
      - title: Anthropic models overview
        url: https://platform.claude.com/docs/en/models/overview
      - title: "Artificial Analysis: Opus 4.6"
        url: https://artificialanalysis.ai/models/claude-opus-4-6
      - title: AA speed methodology
        url: https://artificialanalysis.ai/methodology/performance-benchmarking
    verifiedAt: 2026-12-03
    contextWindowTokens:
      value: 1000000
      basis: cited
      sourceIndexes:
        - 0
    costTier:
      value: 4
      basis: inferred
      sourceIndexes:
        - 0
    speedTier:
      value: 1
      basis: inferred
      sourceIndexes:
        - 1
        - 2
    routes:
      - provider: claude
        model: claude-opus-4-6[1m]
  - modelId: claude-sonnet-5
    vendor: Anthropic
    strengths:
      - long-context
    weaknesses:
      - math-reasoning
      - research-synthesis
    notes: $2/$10; 101 tok/s. Coding evidence is mixed across benchmarks.
    sources:
      - title: Anthropic models overview
        url: https://platform.claude.com/docs/en/models/overview
      - title: "Artificial Analysis: Sonnet 5"
        url: https://artificialanalysis.ai/models/claude-sonnet-5
      - title: AA speed methodology
        url: https://artificialanalysis.ai/methodology/performance-benchmarking
    verifiedAt: 2026-12-03
    contextWindowTokens:
      value: 1000000
      basis: cited
      sourceIndexes:
        - 0
    costTier:
      value: 3
      basis: inferred
      sourceIndexes:
        - 0
    speedTier:
      value: 3
      basis: inferred
      sourceIndexes:
        - 1
        - 2
    routes:
      - provider: claude
        model: claude-sonnet-5
  - modelId: claude-sonnet-5[1m]
    vendor: Anthropic
    strengths:
      - long-context
    weaknesses:
      - math-reasoning
      - research-synthesis
    notes: Base-model evidence; [1m]-specific price and limits unknown.
    sources:
      - title: Anthropic models overview
        url: https://platform.claude.com/docs/en/models/overview
      - title: "Artificial Analysis: Sonnet 5"
        url: https://artificialanalysis.ai/models/claude-sonnet-5
      - title: AA speed methodology
        url: https://artificialanalysis.ai/methodology/performance-benchmarking
    verifiedAt: 2026-12-03
    contextWindowTokens:
      value: 1000000
      basis: cited
      sourceIndexes:
        - 0
    costTier:
      value: 3
      basis: inferred
      sourceIndexes:
        - 0
    speedTier:
      value: 3
      basis: inferred
      sourceIndexes:
        - 1
        - 2
    routes:
      - provider: claude
        model: claude-sonnet-5[1m]
  - modelId: claude-sonnet-4-6
    vendor: Anthropic
    strengths:
      - long-context
    weaknesses:
      - math-reasoning
      - tool-use
    notes: $3/$15; 59 tok/s.
    sources:
      - title: Anthropic models overview
        url: https://platform.claude.com/docs/en/models/overview
      - title: "Artificial Analysis: Sonnet 4.6"
        url: https://artificialanalysis.ai/models/claude-sonnet-4-6
      - title: AA speed methodology
        url: https://artificialanalysis.ai/methodology/performance-benchmarking
    verifiedAt: 2026-12-03
    contextWindowTokens:
      value: 1000000
      basis: cited
      sourceIndexes:
        - 0
    costTier:
      value: 3
      basis: inferred
      sourceIndexes:
        - 0
    speedTier:
      value: 2
      basis: inferred
      sourceIndexes:
        - 1
        - 2
    routes:
      - provider: claude
        model: claude-sonnet-4-6
  - modelId: claude-sonnet-4-6[1m]
    vendor: Anthropic
    strengths:
      - long-context
    weaknesses:
      - math-reasoning
      - tool-use
    notes: Base-model evidence; [1m]-specific price and limits unknown.
    sources:
      - title: Anthropic models overview
        url: https://platform.claude.com/docs/en/models/overview
      - title: "Artificial Analysis: Sonnet 4.6"
        url: https://artificialanalysis.ai/models/claude-sonnet-4-6
      - title: AA speed methodology
        url: https://artificialanalysis.ai/methodology/performance-benchmarking
    verifiedAt: 2026-12-03
    contextWindowTokens:
      value: 1000000
      basis: cited
      sourceIndexes:
        - 0
    costTier:
      value: 3
      basis: inferred
      sourceIndexes:
        - 0
    speedTier:
      value: 2
      basis: inferred
      sourceIndexes:
        - 1
        - 2
    routes:
      - provider: claude
        model: claude-sonnet-4-6[1m]
  - modelId: claude-haiku-4-5
    vendor: Anthropic
    strengths:
      - low-latency
    weaknesses:
      - tool-use
      - coding
    notes: $1/$5; 103 tok/s.
    sources:
      - title: Anthropic models overview
        url: https://platform.claude.com/docs/en/models/overview
      - title: "Artificial Analysis: Haiku 4.5"
        url: https://artificialanalysis.ai/models/claude-4-5-haiku
      - title: AA speed methodology
        url: https://artificialanalysis.ai/methodology/performance-benchmarking
    verifiedAt: 2026-12-03
    contextWindowTokens:
      value: 200000
      basis: cited
      sourceIndexes:
        - 0
    costTier:
      value: 2
      basis: inferred
      sourceIndexes:
        - 0
    speedTier:
      value: 3
      basis: inferred
      sourceIndexes:
        - 1
        - 2
    routes:
      - provider: claude
        model: claude-haiku-4-5
  - modelId: gpt-6.2-astra
    vendor: OpenAI
    strengths:
      - math-reasoning
      - tool-use
      - research-synthesis
      - coding
    weaknesses:
      - fact-checking
      - low-latency
    notes: API $8/$40; ~38 tok/s. Route price/limits unknown.
    sources:
      - title: OpenAI API pricing
        url: https://developers.openai.com/api/docs/pricing
      - title: "AA: GPT-6.2 Astra"
        url: https://artificialanalysis.ai/models/gpt-6-2-astra
      - title: AA speed methodology
        url: https://artificialanalysis.ai/methodology/performance-benchmarking
      - title: OpenAI models
        url: https://developers.openai.com/api/docs/models
    verifiedAt: 2026-12-03
    contextWindowTokens:
      value: 1050000
      basis: cited
      sourceIndexes:
        - 3
    costTier:
      value: 5
      basis: inferred
      sourceIndexes:
        - 0
    speedTier:
      value: 1
      basis: inferred
      sourceIndexes:
        - 1
        - 2
    routes:
      - provider: pi
        model: openai-codex/gpt-6.2-astra
  - modelId: gpt-6.2-sol
    vendor: OpenAI
    strengths:
      - coding
      - tool-use
      - math-reasoning
    weaknesses:
      - low-latency
    notes: API $2/$10; ~59 tok/s. Route price/limits unknown.
    sources:
      - title: OpenAI API pricing
        url: https://developers.openai.com/api/docs/pricing
      - title: "AA: GPT-6.2 Sol"
        url: https://artificialanalysis.ai/models/gpt-6-2-sol
      - title: AA speed methodology
        url: https://artificialanalysis.ai/methodology/performance-benchmarking
      - title: OpenAI models
        url: https://developers.openai.com/api/docs/models
    verifiedAt: 2026-12-03
    contextWindowTokens:
      value: 1050000
      basis: cited
      sourceIndexes:
        - 3
    costTier:
      value: 3
      basis: inferred
      sourceIndexes:
        - 0
    speedTier:
      value: 2
      basis: inferred
      sourceIndexes:
        - 1
        - 2
    routes:
      - provider: codex
        model: gpt-6.2-sol
      - provider: pi
        model: openai-codex/gpt-6.2-sol
  - modelId: gpt-6.1-sol
    vendor: OpenAI
    strengths:
      - math-reasoning
      - tool-use
    weaknesses:
      - fact-checking
      - low-latency
    notes: API $2/$10; 44 tok/s. API context; Codex/ChatGPT Work default is 500K. AA marks deprecated.
    sources:
      - title: OpenAI API pricing
        url: https://developers.openai.com/api/docs/pricing
      - title: "AA: GPT-6.1 Sol"
        url: https://artificialanalysis.ai/models/gpt-6-1-sol
      - title: AA speed methodology
        url: https://artificialanalysis.ai/methodology/performance-benchmarking
      - title: OpenAI GPT-6.1 Sol
        url: https://developers.openai.com/api/docs/models/gpt-6.1-sol
    verifiedAt: 2026-12-03
    contextWindowTokens:
      value: 1050000
      basis: cited
      sourceIndexes:
        - 3
    costTier:
      value: 3
      basis: inferred
      sourceIndexes:
        - 0
    speedTier:
      value: 1
      basis: inferred
      sourceIndexes:
        - 1
        - 2
    routes:
      - provider: codex
        model: gpt-6.1-sol
      - provider: pi
        model: openai-codex/gpt-6.1-sol
  - modelId: gpt-6.1-terra
    vendor: OpenAI
    strengths:
      - multimodal
      - long-context
      - writing
    weaknesses:
      - low-latency
    notes: API $1/$5; 57 tok/s. Latency weakness at max effort. Route price/limits unknown.
    sources:
      - title: OpenAI API pricing
        url: https://developers.openai.com/api/docs/pricing
      - title: "AA: GPT-6.1 Terra"
        url: https://artificialanalysis.ai/models/gpt-6-1-terra
      - title: AA speed methodology
        url: https://artificialanalysis.ai/methodology/performance-benchmarking
      - title: OpenAI models
        url: https://developers.openai.com/api/docs/models
    verifiedAt: 2026-12-03
    contextWindowTokens:
      value: 1050000
      basis: cited
      sourceIndexes:
        - 3
    costTier:
      value: 2
      basis: inferred
      sourceIndexes:
        - 0
    speedTier:
      value: 2
      basis: inferred
      sourceIndexes:
        - 1
        - 2
    routes:
      - provider: codex
        model: gpt-6.1-terra
      - provider: pi
        model: openai-codex/gpt-6.1-terra
  - modelId: gpt-6-astra
    vendor: OpenAI
    strengths:
      - math-reasoning
      - coding
      - multimodal
    weaknesses:
      - low-latency
    notes: API $10/$50; 44 tok/s. AA marks deprecated.
    sources:
      - title: OpenAI pricing
        url: https://developers.openai.com/api/docs/pricing
      - title: "AA: GPT-6 Astra"
        url: https://artificialanalysis.ai/models/gpt-6-astra
      - title: AA methodology
        url: https://artificialanalysis.ai/methodology/performance-benchmarking
      - title: OpenAI GPT-6 Astra
        url: https://developers.openai.com/api/docs/models/gpt-6-astra
    verifiedAt: 2026-12-03
    contextWindowTokens:
      value: 1050000
      basis: cited
      sourceIndexes:
        - 3
    costTier:
      value: 5
      basis: inferred
      sourceIndexes:
        - 0
    speedTier:
      value: 1
      basis: inferred
      sourceIndexes:
        - 1
        - 2
    routes:
      - provider: pi
        model: openai-codex/gpt-6-astra
  - modelId: gpt-6-sol
    vendor: OpenAI
    strengths:
      - long-context
      - multimodal
    weaknesses:
      - coding
      - fact-checking
    notes: API $2/$10; 115 tok/s (max). AA marks deprecated.
    sources:
      - title: OpenAI pricing
        url: https://developers.openai.com/api/docs/pricing
      - title: "AA: GPT-6 Sol"
        url: https://artificialanalysis.ai/models/gpt-6-sol
      - title: AA methodology
        url: https://artificialanalysis.ai/methodology/performance-benchmarking
      - title: OpenAI GPT-6 Sol
        url: https://developers.openai.com/api/docs/models/gpt-6-sol
    verifiedAt: 2026-12-03
    contextWindowTokens:
      value: 1050000
      basis: cited
      sourceIndexes:
        - 3
    costTier:
      value: 3
      basis: inferred
      sourceIndexes:
        - 0
    speedTier:
      value: 3
      basis: inferred
      sourceIndexes:
        - 1
        - 2
    routes:
      - provider: codex
        model: gpt-6-sol
      - provider: pi
        model: openai-codex/gpt-6-sol
  - modelId: gpt-6-luna
    vendor: OpenAI
    strengths:
      - low-latency
    weaknesses:
      - coding
      - math-reasoning
      - fact-checking
    notes: API $0.10/$0.50; ~126 tok/s.
    sources:
      - title: OpenAI pricing
        url: https://developers.openai.com/api/docs/pricing
      - title: "AA: GPT-6 Luna"
        url: https://artificialanalysis.ai/models/gpt-6-luna
      - title: AA methodology
        url: https://artificialanalysis.ai/methodology/performance-benchmarking
      - title: OpenAI models
        url: https://developers.openai.com/api/docs/models
    verifiedAt: 2026-12-03
    contextWindowTokens:
      value: 1050000
      basis: cited
      sourceIndexes:
        - 3
    costTier:
      value: 1
      basis: inferred
      sourceIndexes:
        - 0
    speedTier:
      value: 3
      basis: inferred
      sourceIndexes:
        - 1
        - 2
    routes:
      - provider: codex
        model: gpt-6-luna
      - provider: pi
        model: openai-codex/gpt-6-luna
  - modelId: gpt-5.6-sol
    vendor: OpenAI
    strengths:
      - coding
      - long-context
    weaknesses:
      - research-synthesis
    notes: API $5/$30; 97 tok/s. AA marks deprecated.
    sources:
      - title: OpenAI pricing
        url: https://developers.openai.com/api/docs/pricing
      - title: "AA: GPT-5.6 Sol"
        url: https://artificialanalysis.ai/models/gpt-5-6-sol
      - title: AA methodology
        url: https://artificialanalysis.ai/methodology/performance-benchmarking
      - title: OpenAI GPT-5.6 Sol
        url: https://developers.openai.com/api/docs/models/gpt-5.6-sol
    verifiedAt: 2026-12-03
    contextWindowTokens:
      value: 1050000
      basis: cited
      sourceIndexes:
        - 3
    costTier:
      value: 4
      basis: inferred
      sourceIndexes:
        - 0
    speedTier:
      value: 3
      basis: inferred
      sourceIndexes:
        - 1
        - 2
    routes:
      - provider: pi
        model: openai-codex/gpt-5.6-sol
  - modelId: gpt-5.6-terra
    vendor: OpenAI
    strengths:
      - long-context
      - coding
    weaknesses:
      - fact-checking
    notes: "API $2/$12, which is above the tier 2 band ($6): see cost tier."
    sources:
      - title: OpenAI pricing
        url: https://developers.openai.com/api/docs/pricing
      - title: "AA: GPT-5.6 Terra"
        url: https://artificialanalysis.ai/models/gpt-5-6-terra
      - title: AA methodology
        url: https://artificialanalysis.ai/methodology/performance-benchmarking
      - title: OpenAI GPT-5.6 Terra
        url: https://developers.openai.com/api/docs/models/gpt-5.6-terra
    verifiedAt: 2026-12-03
    contextWindowTokens:
      value: 1050000
      basis: cited
      sourceIndexes:
        - 3
    costTier:
      value: 3
      basis: inferred
      sourceIndexes:
        - 0
    speedTier:
      value: 3
      basis: inferred
      sourceIndexes:
        - 1
        - 2
    routes:
      - provider: pi
        model: openai-codex/gpt-5.6-terra
  - modelId: gpt-5.6-luna
    vendor: OpenAI
    strengths:
      - long-context
      - multimodal
    weaknesses:
      - fact-checking
      - coding
    notes: API $0.20/$1.20; 89 tok/s. AA marks deprecated.
    sources:
      - title: OpenAI pricing
        url: https://developers.openai.com/api/docs/pricing
      - title: "AA: GPT-5.6 Luna"
        url: https://artificialanalysis.ai/models/gpt-5-6-luna
      - title: AA methodology
        url: https://artificialanalysis.ai/methodology/performance-benchmarking
      - title: OpenAI GPT-5.6 Luna
        url: https://developers.openai.com/api/docs/models/gpt-5.6-luna
    verifiedAt: 2026-12-03
    contextWindowTokens:
      value: 1050000
      basis: cited
      sourceIndexes:
        - 3
    costTier:
      value: 1
      basis: inferred
      sourceIndexes:
        - 0
    speedTier:
      value: 3
      basis: inferred
      sourceIndexes:
        - 1
        - 2
    routes:
      - provider: codex
        model: gpt-5.6-luna
      - provider: pi
        model: openai-codex/gpt-5.6-luna
  - modelId: gemini-4-carbon
    vendor: Google
    strengths:
      - coding
      - long-context
      - math-reasoning
      - tool-use
    weaknesses:
      - low-latency
    notes: API $4/$20, not Antigravity quota; 58 tok/s. Strengths are vendor claims.
    sources:
      - title: Gemini API pricing
        url: https://aistudio.google.com/docs/pricing
      - title: "AA: Gemini 4 Carbon"
        url: https://artificialanalysis.ai/models/gemini-4-carbon
      - title: AA methodology
        url: https://artificialanalysis.ai/methodology/performance-benchmarking
      - title: Gemini 4 Carbon model card
        url: https://deepmind.google/models/model-cards/gemini-4-carbon/
        publishedAt: 2026-11-10
    verifiedAt: 2026-12-03
    contextWindowTokens:
      value: 1000000
      basis: cited
      sourceIndexes:
        - 3
    costTier:
      value: 4
      basis: inferred
      sourceIndexes:
        - 0
    speedTier:
      value: 2
      basis: inferred
      sourceIndexes:
        - 1
        - 2
    routes:
      - provider: antigravity
        model: gemini-4-carbon
  - modelId: gemini-4-neon
    vendor: Google
    strengths:
      - coding
      - tool-use
      - long-context
      - research-synthesis
    weaknesses:
      - low-latency
    notes: API $3/$15, not Antigravity quota; ~97 tok/s. Strengths are vendor claims.
    sources:
      - title: Gemini API pricing
        url: https://aistudio.google.com/docs/pricing
      - title: "AA: Gemini 4 Neon"
        url: https://artificialanalysis.ai/models/gemini-4-neon
      - title: AA methodology
        url: https://artificialanalysis.ai/methodology/performance-benchmarking
      - title: Gemini 4 Neon model card
        url: https://deepmind.google/models/model-cards/gemini-4-neon/
        publishedAt: 2026-11-18
    verifiedAt: 2026-12-03
    contextWindowTokens:
      value: 1000000
      basis: cited
      sourceIndexes:
        - 0
        - 3
    costTier:
      value: 3
      basis: inferred
      sourceIndexes:
        - 0
    speedTier:
      value: 3
      basis: inferred
      sourceIndexes:
        - 1
        - 2
    routes:
      - provider: antigravity
        model: gemini-4-neon
  - modelId: gemini-4-hydrogen
    vendor: Google
    strengths:
      - tool-use
      - math-reasoning
      - low-latency
    weaknesses:
      - research-synthesis
    notes: API $1.50/$7.50; ~164 tok/s.
    sources:
      - title: Gemini API pricing
        url: https://aistudio.google.com/docs/pricing
      - title: "AA: Gemini 4 Hydrogen"
        url: https://artificialanalysis.ai/models/gemini-4-hydrogen
      - title: AA methodology
        url: https://artificialanalysis.ai/methodology/performance-benchmarking
    verifiedAt: 2026-12-03
    contextWindowTokens:
      value: 1000000
      basis: cited
      sourceIndexes:
        - 0
    costTier:
      value: 3
      basis: inferred
      sourceIndexes:
        - 0
    speedTier:
      value: 4
      basis: inferred
      sourceIndexes:
        - 1
        - 2
    routes:
      - provider: antigravity
        model: gemini-4-hydrogen
  - modelId: nemotron-3.5-super-vl
    vendor: NVIDIA
    strengths:
      - multimodal
      - low-latency
    weaknesses:
      - tool-use
      - coding
      - math-reasoning
    notes: "Free trial, logged: no confidential data. 328 tok/s. Route context limit unknown."
    sources:
      - title: OpenCode Zen
        url: https://opencode.ai/docs/zen/
      - title: "AA: Nemotron 3.5 Super VL"
        url: https://artificialanalysis.ai/models/nemotron-3-5-super-vl
      - title: AA methodology
        url: https://artificialanalysis.ai/methodology/performance-benchmarking
    verifiedAt: 2026-12-03
    contextWindowTokens:
      value: 1000000
      basis: cited
      sourceIndexes:
        - 1
    costTier:
      value: 1
      basis: inferred
      sourceIndexes:
        - 0
    speedTier:
      value: 5
      basis: inferred
      sourceIndexes:
        - 1
        - 2
    routes:
      - provider: opencode
        model: opencode/nemotron-3.5-super-vl-free
  - modelId: nemotron-3.5-lightning
    vendor: NVIDIA
    strengths:
      - low-latency
    weaknesses:
      - tool-use
      - coding
      - math-reasoning
    notes: "Free trial, logged: no confidential data. 293 tok/s; text only. Route context limit unknown."
    sources:
      - title: OpenCode Zen
        url: https://opencode.ai/docs/zen/
      - title: "AA: Nemotron 3.5 Lightning"
        url: https://artificialanalysis.ai/models/nemotron-3-5-lightning
      - title: AA methodology
        url: https://artificialanalysis.ai/methodology/performance-benchmarking
    verifiedAt: 2026-12-03
    contextWindowTokens:
      value: 1000000
      basis: cited
      sourceIndexes:
        - 1
    costTier:
      value: 1
      basis: inferred
      sourceIndexes:
        - 0
    speedTier:
      value: 5
      basis: inferred
      sourceIndexes:
        - 1
        - 2
    routes:
      - provider: opencode
        model: opencode/nemotron-3.5-lightning-free
  - modelId: hy4-flash
    vendor: Tencent
    strengths:
      - multimodal
      - tool-use
      - low-latency
    weaknesses:
      - coding
    notes: "Weak evidence: vendor claims via secondary source. Speed claimed >150 tok/s, unmeasured. Free on Zen (list $0.070/$0.281); Zen context limit unknown."
    sources:
      - title: OpenCode Zen
        url: https://opencode.ai/docs/zen/
      - title: "Unite.AI: Tencent launches Hy4 flash"
        url: https://unite.ai/tencent-launches-hy4-flash-as-a-lower-cost-multimodal-model
        publishedAt: 2026-11-16
    verifiedAt: 2026-12-03
    contextWindowTokens:
      value: 1000000
      basis: cited
      sourceIndexes:
        - 1
    costTier:
      value: 1
      basis: inferred
      sourceIndexes:
        - 0
        - 1
    speedTier:
      value: 4
      basis: inferred
      sourceIndexes:
        - 1
    routes:
      - provider: opencode
        model: opencode/hy4-flash-free
  - modelId: deepseek-v4.1-flash
    vendor: DeepSeek
    strengths:
      - long-context
      - tool-use
      - multimodal
    weaknesses:
      - math-reasoning
      - coding
    notes: "The handoff identifies the Pi route as version 1017. Canonical speed and context are model-level; OpenCode advertises a free V4.1 Flash tier. Inferred from harness metadata: 200,000 context and 32,000 output on the free route; exact checkpoint and speed parity are unverified."
    sources:
      - title: DeepSeek pricing
        url: https://api-docs.deepseek.com/quick_start/pricing
      - title: "AA: DeepSeek V4.1 Flash 1017"
        url: https://artificialanalysis.ai/models/deepseek-v4-1-flash-1017
      - title: AA methodology
        url: https://artificialanalysis.ai/methodology/performance-benchmarking
      - title: OpenCode Console models (Zen)
        url: https://opencode.ai/docs/zen/
    verifiedAt: 2026-12-03
    contextWindowTokens:
      value: 1000000
      basis: cited
      sourceIndexes:
        - 0
    costTier:
      value: 1
      basis: inferred
      sourceIndexes:
        - 0
    speedTier:
      value: 4
      basis: inferred
      sourceIndexes:
        - 1
        - 2
    routes:
      - provider: pi
        model: deepseek/deepseek-flash
      - provider: opencode
        model: opencode/deepseek-v4.1-flash-free
        costTier:
          value: 1
          basis: inferred
          sourceIndexes:
            - 3
        contextWindowTokens:
          value: 200000
          basis: inferred
        maxOutputTokens:
          value: 32000
          basis: inferred
  - modelId: deepseek-v4-pro
    vendor: DeepSeek
    strengths:
      - coding
      - math-reasoning
    weaknesses:
      - low-latency
    notes: Version 0813; peak $1.32/$3.96; 76 tok/s; text only. Strength evidence is weak.
    sources:
      - title: DeepSeek pricing
        url: https://api-docs.deepseek.com/quick_start/pricing
      - title: "AA: DeepSeek V4 Pro"
        url: https://artificialanalysis.ai/models/deepseek-v4-pro
      - title: AA methodology
        url: https://artificialanalysis.ai/methodology/performance-benchmarking
    verifiedAt: 2026-12-03
    contextWindowTokens:
      value: 1000000
      basis: cited
      sourceIndexes:
        - 0
    costTier:
      value: 2
      basis: inferred
      sourceIndexes:
        - 0
    speedTier:
      value: 2
      basis: inferred
      sourceIndexes:
        - 1
        - 2
    routes:
      - provider: pi
        model: deepseek/deepseek-v4-pro
  - modelId: mimo-v2.6-pro
    vendor: Xiaomi
    strengths:
      - multimodal
    weaknesses:
      - low-latency
    notes: "OpenRouter identifies UltraSpeed as a serving variant of the same Pro checkpoint. Inferred from OpenCode metadata: both list 1,048,576 context and 131,072 output; standard $0.435/$0.87 and UltraSpeed $4.35/$8.70 per million. Speed and cost tiers here are for standard Pro; UltraSpeed performance was not measured on this host."
    sources:
      - title: "AA: MiMo-V2.6-Pro"
        url: https://artificialanalysis.ai/models/mimo-v2-6-pro
      - title: AA methodology
        url: https://artificialanalysis.ai/methodology/performance-benchmarking
      - title: OpenRouter Xiaomi MiMo V2.6 Pro UltraSpeed
        url: https://openrouter.ai/xiaomi/mimo-v2.6-pro-ultraspeed
    verifiedAt: 2026-12-03
    contextWindowTokens:
      value: 1000000
      basis: cited
      sourceIndexes:
        - 0
    costTier:
      value: 1
      basis: inferred
      sourceIndexes:
        - 0
    speedTier:
      value: 2
      basis: inferred
      sourceIndexes:
        - 0
        - 1
    routes:
      - provider: opencode
        model: xiaomi/mimo-v2.6-pro
      - provider: opencode
        model: xiaomi/mimo-v2.6-pro-ultraspeed
        costTier:
          value: 3
          basis: inferred
          sourceIndexes:
            - 2
        contextWindowTokens:
          value: 1048576
          basis: cited
          sourceIndexes:
            - 2
        maxOutputTokens:
          value: 131072
          basis: cited
          sourceIndexes:
            - 2
  - modelId: mimo-v2.6-flash
    vendor: Xiaomi
    strengths:
      - multimodal
    weaknesses:
      - low-latency
    notes: "MiMo-V2.6-Flash is distinct from Pro. OpenCode advertises a free Flash tier. Inferred from harness metadata: 200,000 context and 32,000 output on the free route versus 1,048,576 and 131,072 on Xiaomi. Free-route checkpoint and performance parity are unverified."
    sources:
      - title: "AA: MiMo-V2.6-Flash"
        url: https://artificialanalysis.ai/models/mimo-v2-6-flash
      - title: AA methodology
        url: https://artificialanalysis.ai/methodology/performance-benchmarking
      - title: OpenCode Zen
        url: https://opencode.ai/docs/zen/
    verifiedAt: 2026-12-03
    contextWindowTokens:
      value: 1000000
      basis: cited
      sourceIndexes:
        - 0
    costTier:
      value: 1
      basis: inferred
      sourceIndexes:
        - 0
        - 2
    speedTier:
      value: 1
      basis: inferred
      sourceIndexes:
        - 0
        - 1
    routes:
      - provider: opencode
        model: xiaomi/mimo-v2.6-flash
      - provider: opencode
        model: opencode/mimo-v2.6-flash-free
        costTier:
          value: 1
          basis: inferred
          sourceIndexes:
            - 2
        contextWindowTokens:
          value: 200000
          basis: inferred
        maxOutputTokens:
          value: 32000
          basis: inferred
ignoredRoutes: []
migrationConflicts: []
`;
