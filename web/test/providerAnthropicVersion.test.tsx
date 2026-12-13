// Black-box tests for the Anthropic API version selector in the provider dialog.
// Written from the requirements only (production-blind); synthetic data, mocked
// transport. Technique tags: [EP] equivalence partitioning, [BVA] boundary value
// analysis, [DT] decision table, [ST] state transition.
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Providers } from "../src/pages/Providers";
import { I18nProvider } from "../src/lib/i18n";
import type { Provider } from "../src/types";

const success = vi.fn(), error = vi.fn();
vi.mock("../src/auth", () => ({ useAuth: () => ({ user: { id: 1, role: "admin" } }) }));
vi.mock("../src/components/Toast", () => ({ useToast: () => ({ success, error }) }));

const V = { legacy: "2023-06-01", current: "2026-10-21" } as const;
const PRIMARY = "Anthropic API version";
const altName = (n: number) => `Anthropic API version, alternate endpoint ${n}`;
const EXPECTED_OPTIONS = [[V.legacy, "2023-06-01 (default)"], [V.current, "2026-10-21"]];
const TYPE_VALUES = ["anthropic", "openai_completion", "openai_responses", "google_generative_ai"];
/** A save/test of a provider never configured with a version must not migrate it. */
const NOT_MIGRATED = [null, V.legacy];

const base = { hasKey: false, extraHeaders: null, maxOutputTokens: null, enabled: true, createdAt: 0, proxyId: null };
const fixtures: Provider[] = [
  { ...base, id: 1, name: "syn-anthropic-current", type: "anthropic", baseUrl: "http://mock.invalid/a1", anthropicVersion: V.current,
    altEndpoints: [
      { type: "anthropic", baseUrl: "http://mock.invalid/a1-alt1" },
      { type: "openai_completion", baseUrl: "http://mock.invalid/a1-alt2/v1" },
      { type: "anthropic", baseUrl: "http://mock.invalid/a1-alt3", anthropicVersion: V.current },
    ] },
  { ...base, id: 2, name: "syn-anthropic-null", type: "anthropic", baseUrl: "http://mock.invalid/a2", anthropicVersion: null,
    altEndpoints: [
      { type: "anthropic", baseUrl: "http://mock.invalid/a2-alt1", anthropicVersion: null },
      { type: "anthropic", baseUrl: "http://mock.invalid/a2-alt2", anthropicVersion: V.current },
    ] },
  { ...base, id: 3, name: "syn-anthropic-absent", type: "anthropic", baseUrl: "http://mock.invalid/a3", altEndpoints: null },
  { ...base, id: 4, name: "syn-openai", type: "openai_completion", baseUrl: "http://mock.invalid/o4/v1",
    altEndpoints: [{ type: "openai_responses", baseUrl: "http://mock.invalid/o4-alt1/v1" }] },
];

let providers: Provider[];
let requests: Array<{ path: string; method: string; body?: any }>;
const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });
const fetchMock = vi.fn(async (path: string, init: RequestInit = {}) => {
  const method = init.method ?? "GET", body = init.body ? JSON.parse(String(init.body)) : undefined;
  requests.push({ path, method, body });
  if (path === "/admin/api/settings/ui-language") return json({ language: "en" });
  if (path === "/admin/api/providers" && method === "GET") return json({ providers });
  if (path === "/admin/api/provider-models") return json({ providerModels: [] });
  if (path === "/admin/api/proxies") return json({ proxies: [] });
  if (path === "/admin/api/providers/test" && method === "POST") return json({ ok: true, message: "ok", models: ["syn-model"] });
  if (path === "/admin/api/providers" && method === "POST") return json({ provider: { ...base, id: 99, ...body } });
  const patch = /^\/admin\/api\/providers\/(\d+)$/.exec(path);
  if (patch && method === "PATCH") return json({ provider: { ...providers.find((p) => p.id === Number(patch[1])), ...body } });
  throw new Error(`Unexpected request: ${method} ${path}`);
});
beforeEach(() => {
  providers = JSON.parse(JSON.stringify(fixtures));
  requests = []; localStorage.clear(); vi.clearAllMocks(); vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const sel = (name: string) => screen.getByRole("combobox", { name }) as HTMLSelectElement;
const querySel = (name: string) => screen.queryByRole("combobox", { name });
const optionsOf = (s: HTMLSelectElement) => Array.from(s.options).map((o) => [o.value, o.textContent?.trim()]);
/** Provider-type selects in DOM order: [0] is the primary, [i+1] is alternate row i+1. */
const typeSelects = () => (screen.getAllByRole("combobox") as HTMLSelectElement[])
  .filter((s) => Array.from(s.options).map((o) => o.value).sort().join() === [...TYPE_VALUES].sort().join());
const change = (s: HTMLSelectElement, value: string) => fireEvent.change(s, { target: { value } });
const mutations = (path: string, method: string) => requests.filter((r) => r.path === path && r.method === method);

async function mount() {
  render(<I18nProvider><Providers /></I18nProvider>);
  await screen.findByText(fixtures[0].name);
}
async function openEdit(id: number) {
  await mount();
  const row = screen.getByText(fixtures.find((p) => p.id === id)!.name).closest("tr")!;
  fireEvent.click(within(row).getAllByRole("button")[0]);
  await screen.findByRole("heading", { name: "Edit provider" });
}
async function openNew() {
  await mount();
  fireEvent.click(screen.getAllByRole("button", { name: "New provider" })[0]);
  await screen.findByRole("heading", { name: "New provider" });
}
async function saveBody(path: string, method: string, toast: string) {
  fireEvent.click(screen.getByRole("button", { name: "Save", exact: true }));
  await waitFor(() => expect(success).toHaveBeenCalledWith(toast));
  const sent = mutations(path, method);
  expect(sent).toHaveLength(1);
  return sent[0].body;
}
async function testBody() {
  fireEvent.click(screen.getByRole("button", { name: "Test", exact: true }));
  await waitFor(() => expect(mutations("/admin/api/providers/test", "POST")).toHaveLength(1));
  return mutations("/admin/api/providers/test", "POST")[0].body;
}

describe("primary Anthropic API version selector: visibility and options", () => {
  it("[EP] an Anthropic provider shows the selector with exactly the two versions and their labels", async () => {
    await openEdit(1);
    expect(optionsOf(sel(PRIMARY))).toEqual(EXPECTED_OPTIONS);
  });

  it("[EP] a non-Anthropic provider shows no primary or alternate version selector", async () => {
    await openEdit(4);
    expect(querySel(PRIMARY)).toBeNull();
    expect(querySel(altName(1))).toBeNull();
  });

  it("[ST] new provider: hidden for the default type, appears at 2023-06-01 on Anthropic, hides again on OpenAI Responses, reappears", async () => {
    await openNew();
    expect(querySel(PRIMARY)).toBeNull();
    change(typeSelects()[0], "anthropic");
    expect(sel(PRIMARY).value).toBe(V.legacy);
    expect(optionsOf(sel(PRIMARY))).toEqual(EXPECTED_OPTIONS);
    change(typeSelects()[0], "openai_responses");
    expect(querySel(PRIMARY)).toBeNull();
    change(typeSelects()[0], "anthropic");
    expect(querySel(PRIMARY)).not.toBeNull();
  });

  it("[ST] editing a stored OpenAI provider and switching it to Anthropic shows the selector at 2023-06-01", async () => {
    await openEdit(4);
    change(typeSelects()[0], "anthropic");
    expect(sel(PRIMARY).value).toBe(V.legacy);
  });

  it("[ST] switching a stored Anthropic provider to OpenAI hides the selector", async () => {
    await openEdit(1);
    expect(sel(PRIMARY).value).toBe(V.current);
    change(typeSelects()[0], "openai_completion");
    expect(querySel(PRIMARY)).toBeNull();
  });
});

describe("primary selector shows the stored value", () => {
  // [DT] stored anthropicVersion: current | null | field absent -> displayed value
  it.each([
    [1, "2026-10-21 stored", V.current],
    [2, "null stored", V.legacy],
    [3, "field absent", V.legacy],
  ])("[DT] provider %i (%s) shows %s", async (id, _case, shown) => {
    await openEdit(id);
    expect(sel(PRIMARY).value).toBe(shown);
  });
});

describe("alternate endpoint version selectors", () => {
  it("[DT][BVA] each Anthropic row has its own numbered selector (rows 1 and 3), the OpenAI row 2 has none, and no row inherits the primary", async () => {
    await openEdit(1); // primary 2026-10-21; alt1 anthropic (absent), alt2 openai, alt3 anthropic 2026-10-21
    expect(sel(PRIMARY).value).toBe(V.current);
    expect(sel(altName(1)).value).toBe(V.legacy);
    expect(optionsOf(sel(altName(1)))).toEqual(EXPECTED_OPTIONS);
    expect(querySel(altName(2))).toBeNull();
    expect(sel(altName(3)).value).toBe(V.current);
    expect(optionsOf(sel(altName(3)))).toEqual(EXPECTED_OPTIONS);
  });

  it("[DT] alternate rows show their own value when the primary is null (null -> 2023-06-01, stored 2026-10-21 -> 2026-10-21)", async () => {
    await openEdit(2);
    expect(sel(PRIMARY).value).toBe(V.legacy);
    expect(sel(altName(1)).value).toBe(V.legacy);
    expect(sel(altName(2)).value).toBe(V.current);
  });

  it("[EP] a non-Anthropic alternate row of a non-Anthropic provider has no selector", async () => {
    await openEdit(4);
    expect(querySel(altName(1))).toBeNull();
  });

  it("[ST] changing an OpenAI alternate row to Anthropic shows its selector at 2023-06-01", async () => {
    await openEdit(4);
    change(typeSelects()[1], "anthropic");
    expect(sel(altName(1)).value).toBe(V.legacy);
    change(typeSelects()[1], "openai_responses");
    expect(querySel(altName(1))).toBeNull();
  });

  it("[ST] a newly added row switched to Anthropic starts at 2023-06-01 even when the primary is 2026-10-21", async () => {
    await openNew();
    change(typeSelects()[0], "anthropic");
    change(sel(PRIMARY), V.current);
    fireEvent.click(screen.getByRole("button", { name: "Add endpoint" }));
    expect(typeSelects()).toHaveLength(2);
    if (typeSelects()[1].value !== "anthropic") {
      expect(querySel(altName(1))).toBeNull();
      change(typeSelects()[1], "anthropic");
    }
    expect(sel(altName(1)).value).toBe(V.legacy);
    expect(sel(PRIMARY).value).toBe(V.current);
  });
});

describe("saving sends the chosen versions", () => {
  it("[EP][ST] changing the primary of a legacy provider to 2026-10-21 saves anthropicVersion 2026-10-21", async () => {
    await openEdit(2);
    change(sel(PRIMARY), V.current);
    expect(sel(PRIMARY).value).toBe(V.current);
    const body = await saveBody("/admin/api/providers/2", "PATCH", "Provider updated");
    expect(body.anthropicVersion).toBe(V.current);
  });

  it("[BVA][ST] changing the primary from 2026-10-21 back to the default does not keep sending 2026-10-21", async () => {
    await openEdit(1);
    change(sel(PRIMARY), V.legacy);
    const body = await saveBody("/admin/api/providers/1", "PATCH", "Provider updated");
    expect(NOT_MIGRATED).toContain(body.anthropicVersion);
  });

  it("[DT] changing alternate row 1 to 2026-10-21 saves it there while the primary and row 2 keep their own values", async () => {
    await openEdit(2);
    change(sel(altName(1)), V.current);
    const body = await saveBody("/admin/api/providers/2", "PATCH", "Provider updated");
    expect(body.altEndpoints).toHaveLength(2);
    expect(body.altEndpoints[0]).toMatchObject({ type: "anthropic", baseUrl: "http://mock.invalid/a2-alt1", anthropicVersion: V.current });
    expect(body.altEndpoints[1]).toMatchObject({ type: "anthropic", baseUrl: "http://mock.invalid/a2-alt2", anthropicVersion: V.current });
    expect(NOT_MIGRATED).toContain(body.anthropicVersion);
  });

  it("[DT] changing alternate row 1 of provider 1 keeps row 3's stored 2026-10-21 and the primary's 2026-10-21", async () => {
    await openEdit(1);
    change(sel(altName(1)), V.current);
    const body = await saveBody("/admin/api/providers/1", "PATCH", "Provider updated");
    expect(body.anthropicVersion).toBe(V.current);
    expect(body.altEndpoints).toHaveLength(3);
    expect(body.altEndpoints[0].anthropicVersion).toBe(V.current);
    expect(body.altEndpoints[1].type).toBe("openai_completion");
    expect(body.altEndpoints[2].anthropicVersion).toBe(V.current);
  });

  // [DT] untouched legacy providers: stored null | absent -> saved null or 2023-06-01, never 2026-10-21
  it.each([
    [2, "null stored"],
    [3, "field absent"],
  ])("[DT] opening and saving legacy provider %i (%s) without touching the selector does not migrate it", async (id) => {
    await openEdit(id);
    const body = await saveBody(`/admin/api/providers/${id}`, "PATCH", "Provider updated");
    expect(NOT_MIGRATED).toContain(body.anthropicVersion);
    if (id === 2) {
      expect([undefined, ...NOT_MIGRATED]).toContain(body.altEndpoints[0].anthropicVersion);
      expect(body.altEndpoints[1].anthropicVersion).toBe(V.current);
    }
  });

  it("[EP] opening and saving a 2026-10-21 provider untouched keeps 2026-10-21 on the primary and its rows", async () => {
    await openEdit(1);
    const body = await saveBody("/admin/api/providers/1", "PATCH", "Provider updated");
    expect(body.anthropicVersion).toBe(V.current);
    expect([undefined, ...NOT_MIGRATED]).toContain(body.altEndpoints[0].anthropicVersion);
    expect(body.altEndpoints[2].anthropicVersion).toBe(V.current);
  });

  it("[ST] a new Anthropic provider set to 2026-10-21 is created with anthropicVersion 2026-10-21", async () => {
    await openNew();
    change(typeSelects()[0], "anthropic");
    fireEvent.change(screen.getByPlaceholderText("e.g. openai-official"), { target: { value: "syn-new" } });
    fireEvent.change(screen.getByPlaceholderText("https://api.anthropic.com"), { target: { value: "http://mock.invalid/new" } });
    change(sel(PRIMARY), V.current);
    const body = await saveBody("/admin/api/providers", "POST", "Provider created");
    expect(body).toMatchObject({ name: "syn-new", type: "anthropic", anthropicVersion: V.current });
  });
});

describe("connection test sends the selected primary version", () => {
  it("[EP] a stored 2026-10-21 provider tests with anthropicVersion 2026-10-21", async () => {
    await openEdit(1);
    expect((await testBody()).anthropicVersion).toBe(V.current);
  });

  it("[ST] after changing a legacy provider to 2026-10-21 (unsaved) the test sends 2026-10-21", async () => {
    await openEdit(2);
    change(sel(PRIMARY), V.current);
    expect((await testBody()).anthropicVersion).toBe(V.current);
  });

  it("[BVA][ST] after changing a 2026-10-21 provider back to the default the test does not send 2026-10-21", async () => {
    await openEdit(1);
    change(sel(PRIMARY), V.legacy);
    expect(NOT_MIGRATED).toContain((await testBody()).anthropicVersion);
  });

  it("[EP] an untouched legacy provider tests with the default (null or 2023-06-01)", async () => {
    await openEdit(3);
    expect(NOT_MIGRATED).toContain((await testBody()).anthropicVersion);
  });
});
