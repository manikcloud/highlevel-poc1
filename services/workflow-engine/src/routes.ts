/**
 * workflow-engine HTTP API.
 * Every location-scoped route runs requireLocation (401 bad/missing token,
 * 403 token for another location). POST /v1/dlq/:id/replay is the one
 * exception: its path carries no locationId, so requireLocation cannot
 * apply — it is an operator route (same trust boundary as the DLQ subject
 * itself) and is documented as such.
 */
import type { FastifyInstance } from "fastify";
import { ApiError, requireLocation } from "@poc1/common";
import type { PoolLike } from "./store.ts";
import {
  createWorkflow,
  getExecution,
  getExecutionForStepRow,
  getWorkflow,
  listExecutions,
  updateExecution,
} from "./store.ts";
import { validateSteps } from "./steps.ts";
import { scheduleExecution } from "./scheduler.ts";
import type { SchedulerRedis } from "./scheduler.ts";

export interface WorkflowRouteDeps {
  pool: PoolLike;
  redis: SchedulerRedis;
  /** Clock seam (tests drive a fake clock; production uses wall time). */
  nowFn?: () => Date;
}

function serializeWorkflow(workflow: {
  id: string;
  locationId: string;
  name: string;
  steps: unknown;
  createdAt: string;
}) {
  return {
    id: workflow.id,
    locationId: workflow.locationId,
    name: workflow.name,
    steps: workflow.steps,
    createdAt: workflow.createdAt,
  };
}

function serializeExecution(execution: {
  id: string;
  locationId: string;
  workflowId: string;
  contactId: string;
  status: string;
  currentStep: number;
  nextRunAt: string | null;
  createdAt: string;
  updatedAt: string;
}) {
  return {
    id: execution.id,
    locationId: execution.locationId,
    workflowId: execution.workflowId,
    contactId: execution.contactId,
    status: execution.status,
    currentStep: execution.currentStep,
    nextRunAt: execution.nextRunAt,
    createdAt: execution.createdAt,
    updatedAt: execution.updatedAt,
  };
}

export function registerWorkflowRoutes(fastify: FastifyInstance, deps: WorkflowRouteDeps): void {
  fastify.post("/v1/locations/:locationId/workflows", async (request, reply) => {
    const { locationId } = request.params as { locationId: string };
    await requireLocation(request, locationId);
    const body = (request.body ?? {}) as { name?: unknown; steps?: unknown };
    if (typeof body.name !== "string" || body.name.trim().length === 0) {
      throw new ApiError(400, "name must be a non-empty string");
    }
    const steps = validateSteps(body.steps);
    const workflow = await createWorkflow(deps.pool, locationId, body.name.trim(), steps);
    return reply.status(201).send({ workflow: serializeWorkflow(workflow) });
  });

  fastify.get("/v1/locations/:locationId/workflows/:id", async (request) => {
    const { locationId, id } = request.params as { locationId: string; id: string };
    await requireLocation(request, locationId);
    const workflow = await getWorkflow(deps.pool, locationId, id);
    if (!workflow) {
      throw new ApiError(404, "workflow not found");
    }
    return { workflow: serializeWorkflow(workflow) };
  });

  fastify.get("/v1/locations/:locationId/executions", async (request) => {
    const { locationId } = request.params as { locationId: string };
    await requireLocation(request, locationId);
    const executions = await listExecutions(deps.pool, locationId);
    return { executions: executions.map(serializeExecution) };
  });

  fastify.post("/v1/dlq/:id/replay", async (request, reply) => {
    const { id } = request.params as { id: string };
    // :id is an execution id, or an execution_steps row id for a failed step.
    const execution =
      (await getExecution(deps.pool, id)) ?? (await getExecutionForStepRow(deps.pool, id));
    if (!execution) {
      throw new ApiError(404, "dlq entry not found");
    }
    const now = (deps.nowFn ?? (() => new Date()))();
    execution.status = "running";
    execution.nextRunAt = now.toISOString();
    await updateExecution(deps.pool, execution);
    await scheduleExecution(deps.redis, execution.id, now);
    return reply.status(202).send({ status: "replayed" });
  });
}
