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
    notes: "$4/$20 per MTok; 106 tok/s (medium). Cost tiers use output price; speed tiers use throughput, not time to answer. 2026-12-04: AA 114 tok/s at max; max output is the synchronous limit (300K batch beta). Antigravity lists 'Claude Opus 5.5 (Thinking)' for AI Pro non-trial; its slug is matched to this ID by name, and route limits are not separately verified."
    sources:
      - title: Anthropic models overview
        url: https://platform.claude.com/docs/en/models/overview
      - title: "Artificial Analysis: Opus 5.5"
        url: https://artificialanalysis.ai/models/claude-opus-5-5
      - title: AA speed methodology
        url: https://artificialanalysis.ai/methodology/performance-benchmarking
      - title: Anthropic models overview (about-claude)
        url: https://platform.claude.com/docs/en/about-claude/models/overview
      - title: Anthropic pricing
        url: https://platform.claude.com/docs/en/about-claude/pricing
      - title: Antigravity models
        url: https://antigravity.google/docs/models
    verifiedAt: 2026-12-04
    contextWindowTokens:
      value: 1000000
      basis: cited
      sourceIndexes:
        - 0
        - 3
    costTier:
      value: 4
      basis: inferred
      sourceIndexes:
        - 0
        - 4
    speedTier:
      value: 3
      basis: inferred
      sourceIndexes:
        - 1
        - 2
    routes:
      - provider: claude
        model: claude-opus-5-5
      - provider: antigravity
        model: claude-opus-5-5
    maxOutputTokens:
      value: 128000
      basis: cited
      sourceIndexes:
        - 3
  - modelId: claude-sonnet-5-5
    vendor: Anthropic
    strengths:
      - coding
      - tool-use
    weaknesses:
      - low-latency
    notes: "$2/$10; 137 tok/s (high). Strength evidence is weak. Latency weakness is at max effort. 2026-12-04: AA 150 tok/s at highest listed effort; max output is the synchronous limit (300K batch beta). Antigravity lists 'Claude Sonnet 5.5 (Thinking)' for AI Pro non-trial; its slug is matched to this ID by name, and route limits are not separately verified."
    sources:
      - title: Anthropic models overview
        url: https://platform.claude.com/docs/en/models/overview
      - title: "Artificial Analysis: Sonnet 5.5"
        url: https://artificialanalysis.ai/models/claude-sonnet-5-5
      - title: AA speed methodology
        url: https://artificialanalysis.ai/methodology/performance-benchmarking
      - title: Anthropic models overview (about-claude)
        url: https://platform.claude.com/docs/en/about-claude/models/overview
      - title: Anthropic pricing
        url: https://platform.claude.com/docs/en/about-claude/pricing
      - title: Antigravity models
        url: https://antigravity.google/docs/models
    verifiedAt: 2026-12-04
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
        - 4
    speedTier:
      value: 4
      basis: inferred
      sourceIndexes:
        - 1
        - 2
    routes:
      - provider: claude
        model: claude-sonnet-5-5
      - provider: antigravity
        model: claude-sonnet-5-5
    maxOutputTokens:
      value: 128000
      basis: cited
      sourceIndexes:
        - 3
  - modelId: claude-haiku-5-5
    vendor: Anthropic
    strengths:
      - low-latency
    weaknesses:
      - math-reasoning
      - coding
    notes: "From $0.10/$0.50, long context costs more; 215 tok/s (medium). 2026-12-04: $0.10/$0.50 up to 100K prompt tokens, $0.50/$2.50 above; AA 248 tok/s at highest listed effort. Max output is the synchronous limit (300K batch beta)."
    sources:
      - title: Anthropic models overview
        url: https://platform.claude.com/docs/en/models/overview
      - title: "Artificial Analysis: Haiku 5.5"
        url: https://artificialanalysis.ai/models/claude-haiku-5-5
      - title: AA speed methodology
        url: https://artificialanalysis.ai/methodology/performance-benchmarking
      - title: Anthropic models overview (about-claude)
        url: https://platform.claude.com/docs/en/about-claude/models/overview
      - title: Anthropic pricing
        url: https://platform.claude.com/docs/en/about-claude/pricing
    verifiedAt: 2026-12-04
    contextWindowTokens:
      value: 1000000
      basis: cited
      sourceIndexes:
        - 0
        - 3
    costTier:
      value: 1
      basis: inferred
      sourceIndexes:
        - 0
        - 4
    speedTier:
      value: 5
      basis: inferred
      sourceIndexes:
        - 1
        - 2
    routes:
      - provider: claude
        model: claude-haiku-5-5
    maxOutputTokens:
      value: 128000
      basis: cited
      sourceIndexes:
        - 3
  - modelId: claude-fable-5-2
    vendor: Anthropic
    strengths:
      - math-reasoning
      - tool-use
      - research-synthesis
      - planning
    weaknesses:
      - low-latency
    notes: "$8/$40; 109 tok/s. 2026-12-04: max output is the synchronous limit."
    sources:
      - title: Anthropic models overview
        url: https://platform.claude.com/docs/en/models/overview
      - title: "Artificial Analysis: Fable 5.2"
        url: https://artificialanalysis.ai/models/claude-fable-5-2
      - title: AA speed methodology
        url: https://artificialanalysis.ai/methodology/performance-benchmarking
      - title: Anthropic models overview (about-claude)
        url: https://platform.claude.com/docs/en/about-claude/models/overview
      - title: Anthropic pricing
        url: https://platform.claude.com/docs/en/about-claude/pricing
    verifiedAt: 2026-12-04
    contextWindowTokens:
      value: 1000000
      basis: cited
      sourceIndexes:
        - 0
        - 3
    costTier:
      value: 5
      basis: inferred
      sourceIndexes:
        - 0
        - 4
    speedTier:
      value: 3
      basis: inferred
      sourceIndexes:
        - 1
        - 2
    routes:
      - provider: claude
        model: claude-fable-5-2
    maxOutputTokens:
      value: 128000
      basis: cited
      sourceIndexes:
        - 3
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
    notes: "API $8/$40; ~38 tok/s. Route price/limits unknown. 2026-12-04: native API max output 128,000, max input 922,000; AA 37 tok/s."
    sources:
      - title: OpenAI API pricing
        url: https://developers.openai.com/api/docs/pricing
      - title: "AA: GPT-6.2 Astra"
        url: https://artificialanalysis.ai/models/gpt-6-2-astra
      - title: AA speed methodology
        url: https://artificialanalysis.ai/methodology/performance-benchmarking
      - title: OpenAI models
        url: https://developers.openai.com/api/docs/models
      - title: "OpenAI model: GPT-6.2 Astra"
        url: https://developers.openai.com/api/docs/models/gpt-6.2-astra
    verifiedAt: 2026-12-04
    contextWindowTokens:
      value: 1050000
      basis: cited
      sourceIndexes:
        - 3
        - 4
    costTier:
      value: 5
      basis: inferred
      sourceIndexes:
        - 0
        - 4
    speedTier:
      value: 1
      basis: inferred
      sourceIndexes:
        - 1
        - 2
    routes:
      - provider: pi
        model: openai-codex/gpt-6.2-astra
    maxOutputTokens:
      value: 128000
      basis: cited
      sourceIndexes:
        - 4
  - modelId: gpt-6.2-sol
    vendor: OpenAI
    strengths:
      - coding
      - tool-use
      - math-reasoning
    weaknesses:
      - low-latency
    notes: "API $2/$10; ~59 tok/s. Route price/limits unknown. 2026-12-04: native API max output 128,000, max input 922,000; AA 55 tok/s."
    sources:
      - title: OpenAI API pricing
        url: https://developers.openai.com/api/docs/pricing
      - title: "AA: GPT-6.2 Sol"
        url: https://artificialanalysis.ai/models/gpt-6-2-sol
      - title: AA speed methodology
        url: https://artificialanalysis.ai/methodology/performance-benchmarking
      - title: OpenAI models
        url: https://developers.openai.com/api/docs/models
      - title: "OpenAI model: GPT-6.2 Sol"
        url: https://developers.openai.com/api/docs/models/gpt-6.2-sol
    verifiedAt: 2026-12-04
    contextWindowTokens:
      value: 1050000
      basis: cited
      sourceIndexes:
        - 3
        - 4
    costTier:
      value: 3
      basis: inferred
      sourceIndexes:
        - 0
        - 4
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
    maxOutputTokens:
      value: 128000
      basis: cited
      sourceIndexes:
        - 4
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
    notes: "API $1/$5; 57 tok/s. Latency weakness at max effort. Route price/limits unknown. 2026-12-04: native API max output 128,000; AA 52 tok/s."
    sources:
      - title: OpenAI API pricing
        url: https://developers.openai.com/api/docs/pricing
      - title: "AA: GPT-6.1 Terra"
        url: https://artificialanalysis.ai/models/gpt-6-1-terra
      - title: AA speed methodology
        url: https://artificialanalysis.ai/methodology/performance-benchmarking
      - title: OpenAI models
        url: https://developers.openai.com/api/docs/models
      - title: "OpenAI model: GPT-6.1 Terra"
        url: https://developers.openai.com/api/docs/models/gpt-6.1-terra
    verifiedAt: 2026-12-04
    contextWindowTokens:
      value: 1050000
      basis: cited
      sourceIndexes:
        - 3
        - 4
    costTier:
      value: 2
      basis: inferred
      sourceIndexes:
        - 0
        - 4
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
    maxOutputTokens:
      value: 128000
      basis: cited
      sourceIndexes:
        - 4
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
    notes: "API $0.10/$0.50; ~126 tok/s. 2026-12-04: native API max output 128,000; AA 139 tok/s (speed tier kept at the approved calibration)."
    sources:
      - title: OpenAI pricing
        url: https://developers.openai.com/api/docs/pricing
      - title: "AA: GPT-6 Luna"
        url: https://artificialanalysis.ai/models/gpt-6-luna
      - title: AA methodology
        url: https://artificialanalysis.ai/methodology/performance-benchmarking
      - title: OpenAI models
        url: https://developers.openai.com/api/docs/models
      - title: "OpenAI model: GPT-6 Luna"
        url: https://developers.openai.com/api/docs/models/gpt-6-luna
    verifiedAt: 2026-12-04
    contextWindowTokens:
      value: 1050000
      basis: cited
      sourceIndexes:
        - 3
        - 4
    costTier:
      value: 1
      basis: inferred
      sourceIndexes:
        - 0
        - 4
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
    maxOutputTokens:
      value: 128000
      basis: cited
      sourceIndexes:
        - 4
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
    notes: "API $4/$20, not Antigravity quota; 58 tok/s. Strengths are vendor claims. 2026-12-04: 1,048,576 is a unified input+output window. Max output 65,536 is the default synchronous limit; up to 1,048,576 with long decode. AA 52 tok/s (high)."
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
      - title: "Gemini API: Gemini 4 Carbon"
        url: https://aistudio.google.com/docs/models/gemini-4-carbon
    verifiedAt: 2026-12-04
    contextWindowTokens:
      value: 1048576
      basis: cited
      sourceIndexes:
        - 4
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
    maxOutputTokens:
      value: 65536
      basis: cited
      sourceIndexes:
        - 4
  - modelId: gemini-4-neon
    vendor: Google
    strengths:
      - coding
      - tool-use
      - long-context
      - research-synthesis
    weaknesses:
      - low-latency
    notes: "API $3/$15, not Antigravity quota; ~97 tok/s. Strengths are vendor claims. 2026-12-04: 1,048,576 is a unified input+output window. Max output 65,536 is the default synchronous limit; up to 1,048,576 with long decode. AA 89 tok/s (xhigh)."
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
      - title: "Gemini API: Gemini 4 Neon"
        url: https://aistudio.google.com/docs/models/gemini-4-neon
    verifiedAt: 2026-12-04
    contextWindowTokens:
      value: 1048576
      basis: cited
      sourceIndexes:
        - 4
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
    maxOutputTokens:
      value: 65536
      basis: cited
      sourceIndexes:
        - 4
  - modelId: gemini-4-hydrogen
    vendor: Google
    strengths:
      - tool-use
      - math-reasoning
      - low-latency
    weaknesses:
      - research-synthesis
    notes: "API $1.50/$7.50; ~164 tok/s. 2026-12-04: 1,048,576 is a unified input+output window. Max output 65,536 is the default synchronous limit; up to 1,048,576 with long decode. AA 165 tok/s (xhigh)."
    sources:
      - title: Gemini API pricing
        url: https://aistudio.google.com/docs/pricing
      - title: "AA: Gemini 4 Hydrogen"
        url: https://artificialanalysis.ai/models/gemini-4-hydrogen
      - title: AA methodology
        url: https://artificialanalysis.ai/methodology/performance-benchmarking
      - title: "Gemini API: Gemini 4 Hydrogen"
        url: https://aistudio.google.com/docs/models/gemini-4-hydrogen
    verifiedAt: 2026-12-04
    contextWindowTokens:
      value: 1048576
      basis: cited
      sourceIndexes:
        - 3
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
    maxOutputTokens:
      value: 65536
      basis: cited
      sourceIndexes:
        - 3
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
    notes: "The handoff identifies the Pi route as version 1017. Canonical speed and context are model-level; OpenCode advertises a free V4.1 Flash tier. Inferred from harness metadata: 200,000 context and 32,000 output on the free route; exact checkpoint and speed parity are unverified. 2026-12-04: API alias deepseek-flash is DeepSeek-V4.1-Flash-1017; max output up to 384K; peak $0.30/$1.20, off-peak half. Speed tier for 1017 stays inferred and was not re-verified: no 1017 tok/s was found this run. The 204 tok/s figure on the AA deepseek-v4-1-flash page applies to the earlier, deprecated version and is not evidence for 1017."
    sources:
      - title: DeepSeek pricing
        url: https://api-docs.deepseek.com/quick_start/pricing
      - title: "AA: DeepSeek V4.1 Flash 1017"
        url: https://artificialanalysis.ai/models/deepseek-v4-1-flash-1017
      - title: AA methodology
        url: https://artificialanalysis.ai/methodology/performance-benchmarking
      - title: OpenCode Console models (Zen)
        url: https://opencode.ai/docs/zen/
    verifiedAt: 2026-12-04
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
      - provider: opencode
        model: deepseek/deepseek-flash
    maxOutputTokens:
      value: 384000
      basis: cited
      sourceIndexes:
        - 0
  - modelId: deepseek-v4-pro
    vendor: DeepSeek
    strengths:
      - coding
      - math-reasoning
    weaknesses:
      - low-latency
    notes: "Version 0813; peak $1.32/$3.96; 76 tok/s; text only. Strength evidence is weak. 2026-12-04: max output up to 384K; off-peak price is half of peak; AA 75 tok/s on the DeepSeek API. OpenCode Zen lists $1.74/$3.48 for its own serving, which is not applied to the direct DeepSeek route."
    sources:
      - title: DeepSeek pricing
        url: https://api-docs.deepseek.com/quick_start/pricing
      - title: "AA: DeepSeek V4 Pro"
        url: https://artificialanalysis.ai/models/deepseek-v4-pro
      - title: AA methodology
        url: https://artificialanalysis.ai/methodology/performance-benchmarking
      - title: OpenCode Zen
        url: https://opencode.ai/docs/zen/
    verifiedAt: 2026-12-04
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
      - provider: opencode
        model: deepseek/deepseek-v4-pro
    maxOutputTokens:
      value: 384000
      basis: cited
      sourceIndexes:
        - 0
  - modelId: mimo-v2.6-pro
    vendor: Xiaomi
    strengths:
      - multimodal
    weaknesses:
      - low-latency
    notes: "OpenRouter identifies UltraSpeed as a serving variant of the same Pro checkpoint. Inferred from OpenCode metadata: both list 1,048,576 context and 131,072 output; standard $0.435/$0.87 and UltraSpeed $4.35/$8.70 per million. Model-level speed and cost tiers are for standard Pro; UltraSpeed performance was not measured on this host. 2026-12-04: AA 47 tok/s for standard Pro. UltraSpeed route speed tier 5 is inferred from the provider's claim of roughly 10x the original's output speed (the fetched sentence was truncated). It is not a measurement."
    sources:
      - title: "AA: MiMo-V2.6-Pro"
        url: https://artificialanalysis.ai/models/mimo-v2-6-pro
      - title: AA methodology
        url: https://artificialanalysis.ai/methodology/performance-benchmarking
      - title: OpenRouter Xiaomi MiMo V2.6 Pro UltraSpeed
        url: https://openrouter.ai/xiaomi/mimo-v2.6-pro-ultraspeed
      - title: Xiaomi MiMo pay-as-you-go pricing
        url: https://mimo.mi.com/docs/en-US/price/pay-as-you-go
      - title: "OpenRouter endpoints: MiMo V2.6 Pro"
        url: https://openrouter.ai/api/v1/models/xiaomi/mimo-v2.6-pro/endpoints
      - title: "OpenRouter endpoints: MiMo V2.6 Pro UltraSpeed"
        url: https://openrouter.ai/api/v1/models/xiaomi/mimo-v2.6-pro-ultraspeed/endpoints
    verifiedAt: 2026-12-04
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
        - 3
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
        speedTier:
          value: 5
          basis: inferred
          sourceIndexes:
            - 5
    maxOutputTokens:
      value: 131072
      basis: cited
      sourceIndexes:
        - 4
  - modelId: mimo-v2.6-flash
    vendor: Xiaomi
    strengths:
      - multimodal
    weaknesses:
      - low-latency
    notes: "MiMo-V2.6-Flash is distinct from Pro. OpenCode advertises a free Flash tier. Inferred from harness metadata: 200,000 context and 32,000 output on the free route versus 1,048,576 and 131,072 on Xiaomi. Free-route checkpoint and performance parity are unverified. 2026-12-04: $0.14/$0.28 per million; AA 33 tok/s."
    sources:
      - title: "AA: MiMo-V2.6-Flash"
        url: https://artificialanalysis.ai/models/mimo-v2-6-flash
      - title: AA methodology
        url: https://artificialanalysis.ai/methodology/performance-benchmarking
      - title: OpenCode Zen
        url: https://opencode.ai/docs/zen/
      - title: Xiaomi MiMo pay-as-you-go pricing
        url: https://mimo.mi.com/docs/en-US/price/pay-as-you-go
      - title: "OpenRouter endpoints: MiMo V2.6 Flash"
        url: https://openrouter.ai/api/v1/models/xiaomi/mimo-v2.6-flash/endpoints
    verifiedAt: 2026-12-04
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
        - 3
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
    maxOutputTokens:
      value: 131072
      basis: cited
      sourceIndexes:
        - 4
  - modelId: grok-4.7
    vendor: xAI
    strengths:
      - coding
    weaknesses: []
    notes: Off-host candidate. $2/$6 per M below 200K prompt, $4/$12 above. AA 86 output tok/s; AA reports below-median intelligence and verbose output. OpenRouter lists 450,000 max completion, a serving limit, so model max output is left absent. Tiers are inferred.
    sources:
      - title: xAI models
        url: https://docs.grok.com/docs/models
      - title: "OpenRouter endpoints: x-ai/grok-4.7"
        url: https://openrouter.ai/api/v1/models/x-ai/grok-4.7/endpoints
      - title: "Artificial Analysis: Grok 4.7"
        url: https://artificialanalysis.ai/models/grok-4-7
      - title: Artificial Analysis performance methodology
        url: https://artificialanalysis.ai/methodology/performance-benchmarking
        publishedAt: 2026-11-03
    verifiedAt: 2026-12-04
    contextWindowTokens:
      value: 500000
      basis: cited
      sourceIndexes:
        - 0
        - 1
    costTier:
      value: 3
      basis: inferred
      sourceIndexes:
        - 0
    speedTier:
      value: 3
      basis: inferred
      sourceIndexes:
        - 2
        - 3
    routes: []
  - modelId: mistral-large-4-0
    vendor: Mistral AI
    strengths:
      - coding
      - tool-use
      - multimodal
    weaknesses:
      - low-latency
    notes: Off-host candidate. Generally available, open weights; agentic coding and cybersecurity. $0.70/$2.10 per M. AA 88 output tok/s, 70.8s time to first token. Max output not stated. Tiers are inferred.
    sources:
      - title: Mistral Large 4 docs
        url: https://docs.mistral.ai/models/mistral-large-4-0
      - title: "Artificial Analysis: Mistral Large 4"
        url: https://artificialanalysis.ai/models/mistral-large-4
      - title: Artificial Analysis performance methodology
        url: https://artificialanalysis.ai/methodology/performance-benchmarking
        publishedAt: 2026-11-03
    verifiedAt: 2026-12-04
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
      value: 3
      basis: inferred
      sourceIndexes:
        - 1
        - 2
    routes: []
  - modelId: qwen4-max
    vendor: Alibaba
    strengths:
      - multimodal
      - tool-use
    weaknesses: []
    notes: Off-host candidate. Multimodal input, text output only; parallel tool calls. International price $1.5/$4.5 per M. Max input 991,808 (983,616 thinking). Max output 131,072 non-thinking, 262,144 thinking (chain-of-thought max 262,144); the field records the non-thinking value. AA 91 output tok/s; AA reports below-median intelligence, slow and verbose tasks. Tiers are inferred.
    sources:
      - title: "Alibaba Model Studio: Qwen4-Max"
        url: https://www.alibabacloud.com/help/en/model-studio/qwen4-max.md
      - title: "Artificial Analysis: Qwen4-Max"
        url: https://artificialanalysis.ai/models/qwen4-max
      - title: Artificial Analysis performance methodology
        url: https://artificialanalysis.ai/methodology/performance-benchmarking
        publishedAt: 2026-11-03
    verifiedAt: 2026-12-04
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
      value: 3
      basis: inferred
      sourceIndexes:
        - 1
        - 2
    maxOutputTokens:
      value: 131072
      basis: cited
      sourceIndexes:
        - 0
    routes: []
  - modelId: glm-5.4
    vendor: Z.ai
    strengths:
      - coding
      - multimodal
    weaknesses:
      - low-latency
    notes: Off-host candidate. Available via Model API and Coding Plan. $1.4/$4.4 per M. The vendor notes overly long thinking loops. Speed tier is inferred from vendor claims (70-80 tok/s peak, up to 200 off-peak), not an independent measurement.
    sources:
      - title: Z.ai GLM-5.4 guide
        url: https://docs.z.ai/guides/llm/glm-5.4.md
      - title: Z.ai pricing
        url: https://docs.z.ai/guides/overview/pricing.md
    verifiedAt: 2026-12-04
    contextWindowTokens:
      value: 1000000
      basis: cited
      sourceIndexes:
        - 0
    costTier:
      value: 2
      basis: inferred
      sourceIndexes:
        - 1
    speedTier:
      value: 3
      basis: inferred
      sourceIndexes:
        - 0
    maxOutputTokens:
      value: 128000
      basis: cited
      sourceIndexes:
        - 0
    routes: []
  - modelId: kimi-k3.1-pro
    vendor: Moonshot AI
    strengths:
      - coding
      - research-synthesis
      - multimodal
    weaknesses:
      - low-latency
    notes: Off-host candidate. Coding, 3D and financial research. $2/$10 per M and 32 output tok/s are third-party Artificial Analysis figures, not vendor pricing; 153s time to first token. Max output not stated. Tiers are inferred.
    sources:
      - title: Kimi platform models
        url: https://platform.kimi.ai/docs/models
      - title: "Artificial Analysis: Kimi K3.1 Pro"
        url: https://artificialanalysis.ai/models/kimi-k3-1-pro
      - title: Artificial Analysis performance methodology
        url: https://artificialanalysis.ai/methodology/performance-benchmarking
        publishedAt: 2026-11-03
    verifiedAt: 2026-12-04
    contextWindowTokens:
      value: 1000000
      basis: cited
      sourceIndexes:
        - 0
    costTier:
      value: 3
      basis: inferred
      sourceIndexes:
        - 1
    speedTier:
      value: 1
      basis: inferred
      sourceIndexes:
        - 1
        - 2
    routes: []
  - modelId: muse-wonder-1.0
    vendor: Meta
    strengths:
      - coding
      - planning
      - tool-use
    weaknesses: []
    notes: Off-host candidate in PREVIEW. Complex software engineering, multi-step planning, parallel tools. $4/$20 per M. AA 91 output tok/s; AA reports it as expensive and slow per task. Max output not stated. Tiers are inferred. Muse Wonder Full is a separate Muse Code-only offering and is not covered.
    sources:
      - title: Meta developer models
        url: https://dev.meta.ai/docs/models
      - title: Meta pricing and rate limits
        url: https://dev.meta.ai/docs/pricing-rate-limits
      - title: "Artificial Analysis: Muse Wonder"
        url: https://artificialanalysis.ai/models/muse-wonder
      - title: Artificial Analysis performance methodology
        url: https://artificialanalysis.ai/methodology/performance-benchmarking
        publishedAt: 2026-11-03
    verifiedAt: 2026-12-04
    contextWindowTokens:
      value: 1048576
      basis: cited
      sourceIndexes:
        - 0
    costTier:
      value: 4
      basis: inferred
      sourceIndexes:
        - 1
    speedTier:
      value: 3
      basis: inferred
      sourceIndexes:
        - 2
        - 3
    routes: []
  - modelId: gemini-4-argon
    vendor: Google
    strengths: []
    weaknesses: []
    notes: "DEPRECATED: from 2026-12-15 requests route to Gemini 4 Carbon. Off-host. $4/$20 per M. 1,048,576 is a unified input+output window; 65,536 is the default synchronous max output (up to 1,048,576 with long decode). SPEED TIER 3 IS A NEUTRAL PLACEHOLDER required by the schema: no throughput evidence was fetched. Do not use it for ranking."
    sources:
      - title: "Gemini API: Gemini 4 Argon"
        url: https://aistudio.google.com/docs/models/gemini-4-argon
      - title: Gemini API pricing
        url: https://aistudio.google.com/docs/pricing
    verifiedAt: 2026-12-04
    contextWindowTokens:
      value: 1048576
      basis: cited
      sourceIndexes:
        - 0
    costTier:
      value: 4
      basis: inferred
      sourceIndexes:
        - 1
    speedTier:
      value: 3
      basis: inferred
    maxOutputTokens:
      value: 65536
      basis: cited
      sourceIndexes:
        - 0
    routes: []
  - modelId: hy4
    vendor: Tencent
    strengths:
      - planning
      - tool-use
      - multimodal
    weaknesses:
      - low-latency
    notes: "Off-host. OpenRouter ID tencent/hy4. Agentic long productivity tasks and visual work. Tencent endpoint $0.417/$1.2505 per M at a 50% discount; $0.834/$2.501 elsewhere (cost tier uses the undiscounted price). AA leaderboard: 82.6s time to first answer token. Completion limits differ by serving provider, so model max output is omitted. SPEED TIER 3 IS A NEUTRAL PLACEHOLDER required by the schema: no throughput evidence was fetched. Do not use it for ranking."
    sources:
      - title: "OpenRouter endpoints: tencent/hy4"
        url: https://openrouter.ai/api/v1/models/tencent/hy4/endpoints
      - title: Tencent Cloud TokenHub
        url: https://www.tencentcloud.com/products/tokenhub
      - title: Artificial Analysis model leaderboard
        url: https://artificialanalysis.ai/leaderboards/models
    verifiedAt: 2026-12-04
    contextWindowTokens:
      value: 1048576
      basis: cited
      sourceIndexes:
        - 0
    costTier:
      value: 2
      basis: inferred
      sourceIndexes:
        - 0
        - 1
    speedTier:
      value: 3
      basis: inferred
    routes: []
  - modelId: nemotron-3-ultra-550b-a55b
    vendor: NVIDIA
    displayName: NVIDIA Nemotron 3 Ultra
    strengths:
      - long-context
      - tool-use
      - math-reasoning
    weaknesses:
      - coding
      - research-synthesis
    notes: "Off-host. Deployable ID nvidia/nemotron-3-ultra-550b-a55b. Reasoning, agentic and tool use. Model supports up to 1M context; default and hosted serving is about 256K. Hosted price $0.25-0.75 input / $1.76-3.30 output per M. Model card: SWE-Bench Verified 70.7 vs 76.2 for GLM-5.1; BrowseComp 44.4. Hosted max output varies, so it is omitted. SPEED TIER 3 IS A NEUTRAL PLACEHOLDER required by the schema: no throughput evidence was fetched. Do not use it for ranking."
    sources:
      - title: NVIDIA Nemotron 3 Ultra model card
        url: https://huggingface.co/nvidia/NVIDIA-Nemotron-3-Ultra-550B-A55B-BF16
        publishedAt: 2026-06-04
      - title: "OpenRouter endpoints: Nemotron 3 Ultra"
        url: https://openrouter.ai/api/v1/models/nvidia/nemotron-3-ultra-550b-a55b/endpoints
    verifiedAt: 2026-12-04
    contextWindowTokens:
      value: 1000000
      basis: cited
      sourceIndexes:
        - 0
    costTier:
      value: 2
      basis: inferred
      sourceIndexes:
        - 1
    speedTier:
      value: 3
      basis: inferred
    routes: []
ignoredRoutes: [ { provider: opencode, model: opencode/seaglass-alpha-free, reason: "OpenCode Zen docs call it a free limited-time stealth model; underlying identity undisclosed (https://opencode.ai/docs/zen/, fetched 2026-12-04)." }, { provider: opencode, model: opencode/tidepool-alpha-free, reason: "OpenCode Zen docs call it a free limited-time stealth model; underlying identity undisclosed (https://opencode.ai/docs/zen/, fetched 2026-12-04)." }, { provider: opencode, model: opencode/iceman-free, reason: "OpenCode Zen docs call it a free limited-time stealth model; underlying identity undisclosed (https://opencode.ai/docs/zen/, fetched 2026-12-04)." }, { provider: opencode, model: opencode/big-pickle, reason: "OpenCode Zen docs call it a free limited-time stealth model; underlying identity undisclosed (https://opencode.ai/docs/zen/, fetched 2026-12-04)." }, { provider: opencode, model: opencode/flint-40b-free, reason: "OpenCode Zen docs list it as free for a limited time to collect feedback, with no vendor or canonical identity; not labelled stealth (https://opencode.ai/docs/zen/, fetched 2026-12-04)." }, { provider: antigravity, model: gemini-pro-orchestrator, reason: "Composite preset: an orchestrator model plans and a separate executor edits and tests (https://antigravity.google/docs/models, fetched 2026-12-04)." }, { provider: antigravity, model: gemini-pro-orchestrator-neon, reason: "Composite planner/executor preset. Docs show 'Orchestrator (Neon)'; matching this slug to that name is inferred (https://antigravity.google/docs/models, fetched 2026-12-04)." } ]
migrationConflicts: []
`;
