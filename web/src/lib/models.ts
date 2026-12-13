import type { ModelDefinition } from "../types/api";

export const DEFAULT_MODEL_ID = "qwen3_tts_0_6b_base_q8_0";

/**
 * Bootstrap fallback only. The authenticated `/api/models` catalogue is the
 * source of truth; keeping labels here lets error/loading states remain useful.
 */
export const FALLBACK_MODELS: ModelDefinition[] = [
  {
    id: DEFAULT_MODEL_ID,
    display_name: "Qwen3-TTS 0.6B Base · Q8_0",
    description: "Fast default with low memory use.",
    size: "0.6B",
    precision: "Q8_0",
    warnings: [],
    is_default: true,
  },
  {
    id: "qwen3_tts_0_6b_base_bf16",
    display_name: "Qwen3-TTS 0.6B Base · BF16",
    description: "Full-precision 0.6B option.",
    size: "0.6B",
    precision: "BF16",
    warnings: ["Lower throughput than the recommended Q8_0 model."],
    is_default: false,
  },
  {
    id: "qwen3_tts_1_7b_base_q8_0",
    display_name: "Qwen3-TTS 1.7B Base · Q8_0",
    description: "Larger quantized option.",
    size: "1.7B",
    precision: "Q8_0",
    warnings: ["May have limited multi-listener headroom."],
    is_default: false,
  },
  {
    id: "qwen3_tts_1_7b_base_bf16",
    display_name: "Qwen3-TTS 1.7B Base · BF16",
    description: "Largest full-precision option.",
    size: "1.7B",
    precision: "BF16",
    warnings: ["Best suited to one active listener on a 12 GB GPU."],
    is_default: false,
  },
];

export function modelLabel(modelId: string): string {
  return (
    FALLBACK_MODELS.find((model) => model.id === modelId)?.display_name ??
    modelId
  );
}
