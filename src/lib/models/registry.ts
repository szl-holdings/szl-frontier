import type { ModelDef } from "@/lib/covenant/types";
import { EMBED_REVISION } from "@/lib/covenant/index-engine";
import { GROK_MODEL_ID, GROK_MODEL_LABEL } from "@/lib/ai/grok-model";

export const PLANNER_MODEL_ID = "kimi-k3.1-pro";
export const REVIEWER_MODEL_ID = "nemotron-3.5-super";

export const MODELS: ModelDef[] = [
  {
    id: GROK_MODEL_ID,
    name: GROK_MODEL_LABEL,
    kind: "reasoner",
    revision: GROK_MODEL_ID,
    status: "active",
    mandate: "Frontier idea compilation and RFC expansion. User-initiated only.",
  },
  {
    id: "grok-4.5",
    name: "Grok 4.5 (retired)",
    kind: "reasoner",
    revision: "grok-4.5",
    status: "retired",
    mandate: "Prior Grok pin. Must not serve; kept so older receipts and routes resolve.",
  },
  {
    id: "lexhash-v1",
    name: "SZL lexhash",
    kind: "embedder",
    revision: EMBED_REVISION,
    status: "active",
    mandate: "Derived retrieval vectors. Current generation. Mixing forbidden.",
  },
  {
    id: "lexhash-v0",
    name: "SZL lexhash (retired)",
    kind: "embedder",
    revision: "szl-lexhash-v0",
    status: "retired",
    mandate: "Prior embedding generation. Must not serve recall.",
  },
  {
    id: "nemotron-specialist",
    name: "NVIDIA specialist (reference)",
    kind: "specialist",
    revision: "open-ref",
    status: "shadow",
    mandate: "Reference specialist for later evaluation plane. Not an authority.",
  },
  {
    id: PLANNER_MODEL_ID,
    name: "Kimi K3.1 Pro",
    kind: "planner",
    revision: PLANNER_MODEL_ID,
    status: "active",
    mandate: "Orchestrator planner and analysis. Operator-initiated only.",
  },
  {
    id: REVIEWER_MODEL_ID,
    name: "Nemotron 3.5 Super",
    kind: "reviewer",
    revision: REVIEWER_MODEL_ID,
    status: "active",
    mandate: "Independent advisory reviewer. Not an authority.",
  },
];

export function routeModel(input: {
  task: "recall" | "expand" | "classify" | "evaluate" | "plan" | "review";
  requestedModel: string;
  embedRevision: string;
}): { allowed: boolean; selected: ModelDef | null; reason: string } {
  const model = MODELS.find((m) => m.id === input.requestedModel);
  if (!model) return { allowed: false, selected: null, reason: "unknown model" };
  if (model.status === "retired") {
    return { allowed: false, selected: model, reason: "retired model cannot serve" };
  }
  if (input.task === "recall") {
    if (model.kind !== "embedder") {
      return { allowed: false, selected: model, reason: "recall requires the active embedder" };
    }
    if (model.revision !== input.embedRevision) {
      return {
        allowed: false,
        selected: model,
        reason: "embedding-generation isolation — mixed vector spaces forbidden",
      };
    }
  }
  if (input.task === "expand" && model.kind !== "reasoner") {
    return { allowed: false, selected: model, reason: "expand requires an active reasoner" };
  }
  if (input.task === "plan" && model.kind !== "planner") {
    return { allowed: false, selected: model, reason: "plan requires an active planner" };
  }
  if (input.task === "review" && model.kind !== "reviewer") {
    return { allowed: false, selected: model, reason: "review requires an active reviewer" };
  }
  if (model.status === "shadow" && input.task !== "evaluate") {
    return { allowed: false, selected: model, reason: "shadow models are evaluation-only" };
  }
  return { allowed: true, selected: model, reason: `routed ${input.task} → ${model.id}` };
}
