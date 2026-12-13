from __future__ import annotations

from dataclasses import dataclass


@dataclass(frozen=True, slots=True)
class ModelDefinition:
    """One stable, user-selectable inference package.

    ``id`` is persisted on jobs and is therefore append-only. ``remote_id`` is
    the model name registered with audio.cpp. They are separate even when they
    currently match so deployment details never leak into job semantics.
    """

    id: str
    remote_id: str
    display_name: str
    size: str
    precision: str
    description: str
    warnings: tuple[str, ...] = ()
    is_default: bool = False
    # Whether this package can be conditioned on a reference WAV + transcript.
    # Every current Qwen3-TTS Base package can; the flag exists so a future
    # non-cloning package is rejected by the voice assignment logic instead of
    # failing at synthesis time.
    supports_voice_cloning: bool = True


MODEL_DEFINITIONS: tuple[ModelDefinition, ...] = (
    ModelDefinition(
        id="qwen3_tts_0_6b_base_q8_0",
        remote_id="qwen3-0.6b-q8",
        display_name="Qwen3-TTS 0.6B Base · Q8_0",
        size="0.6B",
        precision="Q8_0",
        description="Fast default with low memory use and strong measured quality.",
        is_default=True,
    ),
    ModelDefinition(
        id="qwen3_tts_0_6b_base_bf16",
        remote_id="qwen3-0.6b-bf16",
        display_name="Qwen3-TTS 0.6B Base · BF16",
        size="0.6B",
        precision="BF16",
        description="Full-precision 0.6B model; slower and heavier than Q8_0.",
        warnings=("Lower throughput than the recommended Q8_0 model.",),
    ),
    ModelDefinition(
        id="qwen3_tts_1_7b_base_q8_0",
        remote_id="qwen3-1.7b-q8",
        display_name="Qwen3-TTS 1.7B Base · Q8_0",
        size="1.7B",
        precision="Q8_0",
        description="Larger quantized model with lower multi-listener headroom.",
        warnings=("May be marginal with two simultaneous 1.25x listeners.",),
    ),
    ModelDefinition(
        id="qwen3_tts_1_7b_base_bf16",
        remote_id="qwen3-1.7b-bf16",
        display_name="Qwen3-TTS 1.7B Base · BF16",
        size="1.7B",
        precision="BF16",
        description="Largest full-precision option; intended for deliberate comparison.",
        warnings=("Measured throughput is below two listeners at 1.25x.",),
    ),
)

MODEL_BY_ID = {definition.id: definition for definition in MODEL_DEFINITIONS}
DEFAULT_MODEL_ID = next(definition.id for definition in MODEL_DEFINITIONS if definition.is_default)


class UnknownModelError(ValueError):
    pass


def require_model(model_id: str) -> ModelDefinition:
    try:
        return MODEL_BY_ID[model_id]
    except KeyError as exc:
        raise UnknownModelError(f"Unknown synthesis model: {model_id}") from exc


def public_models() -> tuple[ModelDefinition, ...]:
    return MODEL_DEFINITIONS


def capable_model_ids() -> tuple[str, ...]:
    """Ids of the packages that accept a reference voice."""
    return tuple(
        definition.id for definition in MODEL_DEFINITIONS if definition.supports_voice_cloning
    )
