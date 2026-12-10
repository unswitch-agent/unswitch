import { copiedEvidence } from "../disclosure/model-transfer.ts";
import { wrapUntrusted } from "../security/untrusted-text.ts";
import { user } from "../store/db.ts";
// Assistant tools for listing, creating, and deleting Scheduled Tasks.
// Creating or deleting a recurring task always requires user approval (`noAlways: true`).

import { arr, int, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { resolveScheduleTimeoutMinutes, type ScheduleKind, type ScheduleSpec } from "../../shared/types.ts";
import { registerToolProvider, type ToolSpec } from "../core/tools.ts";
import { describeSchedule, normalizeScheduleSpec } from "./cron.ts";
import { createSchedule, deleteSchedule, listSchedules, prepareScheduleName, prepareSchedulePrompt, scheduleProvenance } from "./store.ts";

function buildSpecFromArgs(args: Record<string, unknown>): ScheduleSpec {
  const kind = String(args.kind ?? "daily") as ScheduleKind;
  return normalizeScheduleSpec({
    kind,
    time: args.time,
    daysOfWeek: args.days_of_week,
    dayOfMonth: args.day_of_month,
    intervalMinutes: args.interval_minutes,
    runAt: args.run_at,
    cron: args.cron,
  });
}

export function buildScheduleTools(userId: string): ToolSpec[] {
  return [
    {
      name: "schedules_list",
      label: "List scheduled tasks",
      app: "schedules",
      live: true,
      readsPrivateData: true,
      readsUntrustedExternal: true,
      description: "List all recurring or one-time scheduled tasks configured in the Scheduled tasks menu.",
      parameters: obj({}),
      running: () => "Checking your scheduled tasks",
      run: () => {
        const list = listSchedules(userId);
        if (!list.length) {
          return { text: "No scheduled tasks are configured yet.", summary: "No scheduled tasks" };
        }
        const state = user(userId);
        const lines = list.map((t) => {
          const next = t.nextRunAt ? new Date(t.nextRunAt).toLocaleString() : "paused";
          const model = t.model ? `${t.model.provider}/${t.model.id}` : "default model";
          const timeout = `${resolveScheduleTimeoutMinutes(t)}m`;
          const text = `- [${t.id}] ${t.name} (${t.enabled ? "enabled" : "paused"} · ${describeSchedule(t.schedule)} · ${model} · timeout: ${timeout} · next: ${next})\n  Prompt: ${t.prompt.slice(0, 160)}`;
          return { text, ...scheduleProvenance(state, t) };
        });
        return {
          copiedEvidence: copiedEvidence(lines),
          text: wrapUntrusted("scheduled-tasks", `Scheduled tasks (${list.length}):\n${lines.map(line => line.text).join("\n")}`, "saved scheduled task definitions"),
          summary: `Found ${list.length} scheduled task${list.length === 1 ? "" : "s"}`,
        };
      },
    },

    {
      name: "schedules_create",
      label: "Create scheduled task",
      app: "schedules",
      live: true,
      readsPrivateData: false,
      readsUntrustedExternal: false,
      description:
        "Create a recurring or one-time scheduled task (always asks confirmation first). When converting a chat, synthesize a self-contained repeatable prompt with relative timing and no secrets or one-off noise.",
      parameters: obj({
        name: str({ description: "Short title for the scheduled task." }),
        prompt: str({ description: "Full instruction the assistant will execute each time this task runs." }),
        kind: oneOf(["daily", "weekdays", "weekly", "monthly", "interval", "once", "cron"], {
          description: "Schedule frequency type.",
        }),
        time: opt(str({ description: '24-hour local time "HH:MM" for daily, weekdays, weekly, or monthly.' })),
        days_of_week: opt(arr(int({ description: "Day of week 0 (Sun) to 6 (Sat)." }))),
        day_of_month: opt(int({ description: "Day of month 1-31 for monthly schedules." })),
        interval_minutes: opt(int({ description: "Minutes between runs (5-10080) for interval schedules." })),
        run_at: opt(str({ description: "ISO 8601 date-time string for a one-time schedule." })),
        cron: opt(str({ description: '5-field cron expression (e.g. "0 8 * * 1-5") for cron schedules.' })),
        timeout_minutes: opt(int({ description: "Maximum runtime in minutes for automatic runs (1-180, default 30)." })),
        model_provider: opt(str({ description: "Optional model provider ID (e.g. anthropic, openai, google)." })),
        model_id: opt(str({ description: "Optional model ID when overriding the default model." })),
      }),
      running: (a) => `Scheduling “${String(a?.name ?? "task").slice(0, 40)}”`,
      review: (args, ctx) => {
        const locale = user(userId).settings.locale === "pt-BR" ? "pt-BR" : "en";
        const pt = locale === "pt-BR";
        const preparedName = prepareScheduleName(args.name);
        const preparedPrompt = prepareSchedulePrompt(args.prompt);
        let sched = String(args.kind ?? "daily");
        try {
          sched = describeSchedule(buildSpecFromArgs(args), locale);
        } catch {
          // Keep fallback label; validation runs inside run().
        }
        return {
          outcome: "ask",
          request: {
            kind: "write",
            app: "schedules",
            title: pt ? `Criar tarefa agendada “${preparedName.name}”` : `Create scheduled task “${preparedName.name}”`,
            fields: [
              { label: pt ? "Projeto" : "Project", value: user(userId).projects.find(p => p.id === ctx.projectId)?.name ?? (pt ? "Lista principal" : "Main chat list"), source: "server" },
              { label: pt ? "Agendamento" : "Schedule", value: sched, source: "server" },
              ...preparedPrompt.approvedUrls.map(value => ({ label: pt ? "Endereço nas instruções da tarefa" : "Address in task instructions", value, source: "server" as const })),
              ...(ctx.privateDataRead ? [{ label: pt ? "Privacidade" : "Privacy", value: pt ? "Esta tarefa foi criada em uma conversa com dados privados." : "This task was created in a chat containing private data.", source: "server" as const }] : []),
              ...(args.model_provider && args.model_id
                ? [{ label: pt ? "Modelo" : "Model", value: `${String(args.model_provider)} / ${String(args.model_id)}`, source: "server" as const }]
                : [{ label: pt ? "Modelo" : "Model", value: pt ? "Modelo padrão" : "Default model", source: "server" as const }]),
              ...(args.timeout_minutes !== undefined
                ? [{ label: pt ? "Tempo limite" : "Timeout", value: `${String(args.timeout_minutes)} min`, source: "server" as const }]
                : []),
            ],
            body: preparedPrompt.prompt,
            ...(preparedName.truncated || preparedPrompt.truncated ? { partial: true } : {}),
            noAlways: true,
            oneTimeReason: "schedule-mutation",
          },
        };
      },
      run: (args, ctx) => {
        const schedule = buildSpecFromArgs(args);
        const model =
          typeof args.model_provider === "string" && typeof args.model_id === "string"
            ? { provider: args.model_provider, id: args.model_id }
            : null;
        const task = createSchedule(userId, {
          name: String(args.name ?? ""),
          prompt: String(args.prompt ?? ""),
          model,
          projectId: ctx.projectId,
          ...(args.timeout_minutes !== undefined ? { timeoutMinutes: Number(args.timeout_minutes) } : {}),
          schedule,
          enabled: true,
        }, Date.now(), { createdBy: "assistant", chatId: ctx.chatId, privateContext: ctx.privateDataRead === true, externalUntrustedRead: ctx.externalUntrustedRead === true });
        return {
          text: `Created scheduled task "${task.name}" (${describeSchedule(task.schedule)}). Next run: ${task.nextRunAt ? new Date(task.nextRunAt).toLocaleString() : "not scheduled"}.`,
          summary: `Scheduled ${task.name}`,
        };
      },
    },

    {
      name: "schedules_delete",
      label: "Delete scheduled task",
      app: "schedules",
      live: true,
      readsPrivateData: false,
      readsUntrustedExternal: false,
      description: "Delete a scheduled task by ID. Always asks for user confirmation first.",
      parameters: obj({
        id: str({ description: "Scheduled task ID from schedules_list." }),
      }),
      running: () => "Deleting scheduled task",
      review: (args) => {
        const locale = user(userId).settings.locale === "pt-BR" ? "pt-BR" : "en";
        const pt = locale === "pt-BR";
        const task = listSchedules(userId).find((t) => t.id === String(args.id ?? ""));
        const taskLabel = task?.name ?? String(args.id ?? "");
        return {
          outcome: "ask",
          request: {
            kind: "delete",
            app: "schedules",
            title: pt ? `Excluir tarefa agendada “${taskLabel}”` : `Delete scheduled task “${taskLabel}”`,
            fields: [
              { label: pt ? "Tarefa" : "Task", value: taskLabel, source: "server" },
              ...(task ? [{ label: pt ? "Agendamento" : "Schedule", value: describeSchedule(task.schedule, locale), source: "server" as const }] : []),
              ...(task?.lastRunStatus === "running" ? [pt
                ? { label: "Execução atual", value: "A execução em andamento será concluída.", source: "server" as const }
                : { label: "Current run", value: "The run in progress will finish.", source: "server" as const }] : []),
            ],
            noAlways: true,
            oneTimeReason: "schedule-mutation",
          },
        };
      },
      run: (args) => {
        const ok = deleteSchedule(userId, String(args.id ?? ""));
        if (!ok) throw new Error("That scheduled task was not found.");
        return { text: "Deleted the scheduled task.", summary: "Deleted scheduled task" };
      },
    },
  ];
}

registerToolProvider({
  id: "schedules",
  tools: ({ userId }) => buildScheduleTools(userId),
});
