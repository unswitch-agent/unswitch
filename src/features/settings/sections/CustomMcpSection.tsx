// Advanced Custom MCP servers configuration UI (Streamable HTTP + local stdio).

import { UNVERIFIED_CONNECTOR_ACCESS, type CustomMcpServer, type CustomMcpServerInput, type DisclosurePolicy, type McpTransportKind, type UnverifiedAccessLevel } from "@shared/types";
import { Pencil, PlugZap, Plus, Server, Terminal, Trash2, TriangleAlert } from "lucide-react";
import { type FormEvent, useState } from "react";
import { Button, Card, Choices, EmptyState, Field, IconButton, Modal, Notice, SecretInput, SectionTitle, Segmented, StatusPill, Switch, TextArea, TextInput } from "@/design/ui";
import { disclosureTrustControlId } from "@/features/connections/consentControls";
import { DisclosurePolicyControl } from "@/features/connections/DisclosurePolicyControl";
import { api } from "@/lib/api";
import { useT } from "@/lib/i18n";
import { attempt, useApp } from "@/lib/store";

export function CustomMcpSection() {
  const t = useT();
  const servers = useApp((s) => s.mcpServers);
  const [editing, setEditing] = useState<CustomMcpServer | "new" | null>(null);
  const [deleting, setDeleting] = useState<CustomMcpServer | null>(null);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [busyDelete, setBusyDelete] = useState(false);

  const toggleEnabled = async (server: CustomMcpServer, enabled: boolean) => {
    const updated = await attempt(() => api.updateMcpServer(server.id, { enabled }));
    if (updated) {
      useApp.getState().set({
        mcpServers: useApp.getState().mcpServers.map((s) => (s.id === updated.id ? updated : s)),
      });
    }
  };

  const testServer = async (server: CustomMcpServer) => {
    setTestingId(server.id);
    try {
      const res = await api.testMcpServer(server.id);
      if (res.ok) {
        useApp.getState().toast(t("mcp.testOk", { count: res.tools?.length ?? 0 }), "ok");
      } else {
        useApp.getState().toast(res.error ?? t("mcp.testFailed"), "bad");
      }
    } catch (err) {
      useApp.getState().toast(err instanceof Error ? err.message : t("mcp.testFailed"), "bad");
    } finally {
      setTestingId(null);
    }
  };

  const confirmDelete = async () => {
    if (!deleting) return;
    setBusyDelete(true);
    const done = await attempt(() => api.deleteMcpServer(deleting.id));
    setBusyDelete(false);
    if (done) {
      useApp.getState().set({
        mcpServers: useApp.getState().mcpServers.filter((s) => s.id !== deleting.id),
      });
      useApp.getState().toast(t("mcp.removedToast", { name: deleting.name }));
      setDeleting(null);
    }
  };

  return (
    <div>
      <SectionTitle
        hint={t("mcp.hint")}
        action={
          <Button size="sm" icon={<Plus className="size-4" aria-hidden />} onClick={() => setEditing("new")}>
            {t("mcp.addServer")}
          </Button>
        }
      >
        {t("mcp.title")}
      </SectionTitle>

      {servers.length === 0 ? (
        <EmptyState
          icon={<Server className="size-5" aria-hidden />}
          title={t("mcp.emptyTitle")}
          action={
            <Button icon={<Plus className="size-4" aria-hidden />} onClick={() => setEditing("new")}>
              {t("mcp.addServer")}
            </Button>
          }
        >
          {t("mcp.emptyBody")}
        </EmptyState>
      ) : (
        <Card className="divide-y divide-line">
          {servers.map((server) => (
            <div key={server.id} className="px-4 py-4 sm:px-5">
              <div className="flex flex-wrap items-start gap-x-4 gap-y-3">
                <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-sunken text-ink-2" aria-hidden>
                  {server.transport === "stdio" ? <Terminal className="size-5" /> : <Server className="size-5" />}
                </span>
                <div className="min-w-0 flex-1 basis-52">
                  <div className="flex flex-wrap items-center gap-2">
                    <p className="text-[0.9375rem] font-semibold text-ink [overflow-wrap:anywhere]">{server.name}</p>
                    <StatusPill dot={false} tone={server.transport === "stdio" ? "warn" : "neutral"}>
                      {server.transport === "stdio" ? t("mcp.transport.stdio") : t("mcp.transport.http")}
                    </StatusPill>
                    <StatusPill dot={false}>{t(server.access === "read" ? "mcp.blocked" : "connections.access.ask")}</StatusPill>
                    {server.disclosurePolicy === "trust" && (
                      <StatusPill dot={false} tone={!server.enabled || server.access === "read" ? "neutral" : "ok"}>
                        {t(!server.enabled || server.access === "read" ? "disclosure.inactiveTrust" : "disclosure.sensitiveTrustedBadge")}
                      </StatusPill>
                    )}
                  </div>
                  <p className="mt-1 truncate font-mono text-xs text-ink-3">
                    {server.transport === "http" ? server.url : [server.command, ...(server.args ?? [])].join(" ")}
                  </p>
                  <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[0.8125rem] text-ink-3">
                    {typeof server.toolCount === "number" && <span>{t("mcp.toolsCount", { count: server.toolCount })}</span>}
                    {server.hasAuth && <span>{t("mcp.hasAuth")}</span>}
                  </div>
                  {server.lastError && (
                    <p className="mt-2 flex items-start gap-1.5 text-xs text-bad">
                      <TriangleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden />
                      <span className="break-words">{server.lastError}</span>
                    </p>
                  )}
                </div>
                <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                  <Switch
                    checked={server.enabled}
                    onChange={(v) => void toggleEnabled(server, v)}
                    label={`${server.name}: ${t("common.enabled")}`}
                  />
                  <Button size="sm" variant="secondary" loading={testingId === server.id} icon={<PlugZap className="size-3.5" aria-hidden />} onClick={() => void testServer(server)}>
                    {t("common.test")}
                  </Button>
                  <IconButton label={t("common.edit")} onClick={() => setEditing(server)}>
                    <Pencil className="size-4" />
                  </IconButton>
                  <IconButton label={t("common.delete")} onClick={() => setDeleting(server)}>
                    <Trash2 className="size-4" />
                  </IconButton>
                </div>
              </div>
            </div>
          ))}
        </Card>
      )}

      {editing && <McpServerModal server={editing === "new" ? null : editing} onClose={() => setEditing(null)} />}

      <Modal
        open={deleting !== null}
        onOpenChange={(open) => {
          if (!open && !busyDelete) setDeleting(null);
        }}
        size="sm"
        title={deleting ? t("mcp.deleteConfirm", { name: deleting.name }) : ""}
        description={t("mcp.deleteDesc")}
        footer={
          <>
            <Button variant="ghost" onClick={() => setDeleting(null)} disabled={busyDelete}>
              {t("common.cancel")}
            </Button>
            <Button variant="danger" loading={busyDelete} onClick={() => void confirmDelete()}>
              {t("common.remove")}
            </Button>
          </>
        }
      >
        <p className="text-sm text-ink-3">{t("chatMenu.cannotUndo")}</p>
      </Modal>
    </div>
  );
}

function McpServerModal({ server, onClose }: { server: CustomMcpServer | null; onClose: () => void }) {
  const t = useT();
  const isEdit = server !== null;
  const [name, setName] = useState(server?.name ?? "");
  const [transport, setTransport] = useState<McpTransportKind>(server?.transport ?? "http");
  const [url, setUrl] = useState(server?.url ?? "");
  const [authToken, setAuthToken] = useState("");
  const [command, setCommand] = useState(server?.command ?? "");
  const [argsText, setArgsText] = useState((server?.args ?? []).join("\n"));
  const [access, setAccess] = useState<UnverifiedAccessLevel>(server?.access === "read" ? "read" : "ask");
  const [disclosurePolicy, setDisclosurePolicy] = useState<DisclosurePolicy>(server?.disclosurePolicy ?? "ask");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const resetDisclosureOnDestinationChange = () => {
    if (isEdit && disclosurePolicy === "trust") setDisclosurePolicy("ask");
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const payload: CustomMcpServerInput = {
      name: name.trim(),
      transport,
      access,
      disclosurePolicy,
      ...(transport === "http"
        ? { ...(server?.endpointKey && url.trim() === server.url ? {} : { url: url.trim() }), ...(authToken.trim() ? { authToken: authToken.trim() } : {}) }
        : {
            command: command.trim(),
            args: argsText
              .split("\n")
              .map((l) => l.trim())
              .filter(Boolean),
          }),
    };
    try {
      if (isEdit) {
        await api.updateMcpServer(server.id, payload);
        useApp.getState().toast(t("mcp.updatedToast", { name: payload.name }), "ok");
      } else {
        await api.createMcpServer(payload);
        useApp.getState().toast(t("mcp.addedToast", { name: payload.name }), "ok");
      }
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : t("common.actionFailed"));
      setBusy(false);
    }
  };

  return (
    <Modal
      open
      onOpenChange={(open) => !open && !busy && onClose()}
      size="lg"
      title={isEdit ? t("mcp.modalEditTitle") : t("mcp.modalAddTitle")}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            {t("common.cancel")}
          </Button>
          <Button variant="primary" type="submit" form="mcp-server-form" loading={busy}>
            {t("common.save")}
          </Button>
        </>
      }
    >
      <form id="mcp-server-form" onSubmit={submit} className="space-y-5">
        <Field label={t("common.name")} htmlFor="mcp-name">
          <TextInput id="mcp-name" value={name} onChange={(e) => setName(e.target.value)} placeholder={t("mcp.namePlaceholder")} maxLength={60} autoFocus />
        </Field>

        <Field label={t("mcp.transportLabel")}>
          <Segmented<McpTransportKind>
            label={t("mcp.transportLabel")}
            value={transport}
            onChange={(next) => {
              if (next !== transport) resetDisclosureOnDestinationChange();
              setTransport(next);
            }}
            options={[
              { value: "http", label: t("mcp.transport.http") },
              { value: "stdio", label: t("mcp.transport.stdio") },
            ]}
          />
        </Field>

        {transport === "http" ? (
          <>
            <Field label={t("mcp.urlLabel")} htmlFor="mcp-url" hint={t("mcp.urlHint")}>
              <TextInput
                id="mcp-url"
                value={url}
                onChange={(e) => {
                  setUrl(e.target.value);
                  if (e.target.value.trim() !== (server?.url ?? "")) resetDisclosureOnDestinationChange();
                }}
                placeholder={t("mcp.urlPlaceholder")}
                spellCheck={false}
                autoComplete="off"
              />
            </Field>
            <Field label={t("mcp.tokenLabel")} htmlFor="mcp-token" hint={t("mcp.tokenHint")}>
              <SecretInput
                id="mcp-token"
                value={authToken}
                onChange={(e) => {
                  const next = e.target.value;
                  setAuthToken(next);
                  if (next.length > 0) resetDisclosureOnDestinationChange();
                }}
                placeholder={isEdit && server?.hasAuth ? t("mcp.tokenKeepPlaceholder") : t("mcp.tokenPlaceholder")}
              />
            </Field>
          </>
        ) : (
          <>
            <Notice tone="warn" icon={<TriangleAlert className="size-4.5" aria-hidden />} title={t("mcp.stdioWarningTitle")}>
              {t("mcp.stdioWarningBody")}
            </Notice>
            <Field label={t("mcp.commandLabel")} htmlFor="mcp-command" hint={t("mcp.commandHint")}>
              <TextInput
                id="mcp-command"
                value={command}
                onChange={(e) => {
                  setCommand(e.target.value);
                  if (e.target.value.trim() !== (server?.command ?? "")) resetDisclosureOnDestinationChange();
                }}
                placeholder={t("mcp.commandPlaceholder")}
                className="font-mono text-sm"
                spellCheck={false}
              />
            </Field>
            <Field label={t("mcp.argsLabel")} htmlFor="mcp-args">
              <TextArea
                id="mcp-args"
                value={argsText}
                onChange={(e) => {
                  setArgsText(e.target.value);
                  if (e.target.value !== (server?.args ?? []).join("\n")) resetDisclosureOnDestinationChange();
                }}
                placeholder={t("mcp.argsPlaceholder")}
                rows={3}
                className="font-mono text-sm"
                spellCheck={false}
              />
            </Field>
          </>
        )}

        <Field label={t("mcp.accessLabel")}>
          <Choices<UnverifiedAccessLevel>
            label={t("mcp.accessLabel")}
            value={access}
            disabled={busy}
            onChange={setAccess}
            options={UNVERIFIED_CONNECTOR_ACCESS.map(value => ({
              value,
              label: t(value === "read" ? "mcp.blocked" : "connections.access.ask"),
              hint: t(value === "read" ? "mcp.blockCalls" : "mcp.reviewCalls"),
            }))}
          />
        </Field>

        {(access !== "read" || disclosurePolicy === "trust") && (
          <div data-consent-control={disclosureTrustControlId("mcp")}>
            <Field label={t("disclosure.sensitiveCheck")} hint={t(access === "read" ? "mcp.inactiveHint" : "mcp.disclosureHint")}>
              <DisclosurePolicyControl
                variant="choices"
                label={t("disclosure.sensitiveCheck")}
                value={disclosurePolicy}
                disabled={busy}
                onChange={setDisclosurePolicy}
              />
            </Field>
          </div>
        )}

        {error && (
          <Notice tone="bad" icon={<TriangleAlert className="size-4" aria-hidden />}>
            {error}
          </Notice>
        )}
      </form>
    </Modal>
  );
}
