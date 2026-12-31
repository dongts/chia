/** MCP tool definitions: one thin wrapper per Chia API operation (ported from backend/mcp_server). */
import * as Sentry from "@sentry/cloudflare";
import { McpServer } from "@modelcontextprotocol/server";
import { getMcpAuthContext } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { ChiaApiError, chiaFetch } from "./chia";
import { routeTemplate } from "./sentry";

export interface Props {
  userId: string;
  email?: string | null;
  chiaToken: string;
  chiaRefreshToken?: string;
  /** Set when the bearer is a service key: the shared account and the one group it can reach. */
  service?: { groupId: string; groupName: string };
}

const INSTRUCTIONS =
  "Manage shared expenses, track balances, and settle debts between group members in Chia. " +
  "You are already authenticated via OAuth. Use list_groups to find groups, list_members to find " +
  "member IDs, and list_categories to find category IDs before creating expenses. Amounts are in the " +
  "group currency unless currency_code is given.";

const serviceInstructions = ({ groupId, groupName }: NonNullable<Props["service"]>) =>
  "Chia is the company's shared expense and debt book: who paid, who shares, who owes whom, paying back, " +
  "and team funds. People rarely say Chia; they say sổ nợ, sổ chi tiêu, sổ quỹ, công nợ, ghi nợ, chia tiền, " +
  "chia bill, chia đều, tiền ăn trưa, ai nợ ai, trả nợ, quỹ chung, quỹ team, đóng quỹ, split the bill, the tab, " +
  "who owes whom, settle up, team fund, Tricount or Splitwise. " +
  'You act as "Agent Fleet", one shared Chia account that everyone in the company uses, in the group ' +
  `"${groupName}" (group_id ${groupId}). It is the only group you can reach. Use list_members to find ` +
  "member IDs and list_categories for category IDs. End the description of anything you create with " +
  '"(via Fleet, asked by <name of the person who asked>)". Never guess who paid, who shares, or an ' +
  "amount: ask. You can change or delete only expenses, funds and fund transactions this account created. " +
  "You cannot edit or delete a settlement once recorded, close a fund, or change members: ask a group admin " +
  "to do those in the Chia app. Amounts are in the group currency unless currency_code is given.";

const uuid = (what: string) => z.string().describe(`UUID of the ${what}.`);
const limit = (dflt: number) => z.number().int().min(1).max(100).default(dflt).describe(`Maximum number of items (default ${dflt}, max 100).`);
const offset = z.number().int().min(0).default(0).describe("Number of items to skip for pagination.");

type Result = { content: { type: "text"; text: string }[]; isError?: boolean };

const text = (t: string, isError = false): Result => ({ content: [{ type: "text", text: t }], ...(isError ? { isError } : {}) });

function compact<T extends Record<string, unknown>>(obj: T): Partial<T> {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined && v !== null)) as Partial<T>;
}

/** Report without the API's detail text, which can echo what the user typed. */
export function reportApiError(e: ChiaApiError, method: string, path: string) {
  const route = routeTemplate(path);
  const err = new Error(`Chia API ${e.status} on ${method} ${route}`);
  err.name = "ChiaApiError";
  err.stack = e.stack?.replace(/^.*$/m, `${err.name}: ${err.message}`);
  Sentry.captureException(err, {
    level: e.status >= 500 ? "error" : "warning",
    tags: { "http.status_code": String(e.status), route },
    fingerprint: ["chia-api", method, route, String(e.status)],
  });
}

async function call(method: string, path: string, opts: { query?: Record<string, unknown>; body?: unknown } = {}, done?: string): Promise<Result> {
  const props = getMcpAuthContext()?.props as Props | undefined;
  if (!props?.chiaToken) return text("Not authenticated. Reconnect the Chia integration.", true);
  try {
    const data = await chiaFetch(env, method, path, { token: props.chiaToken, query: opts.query as never, body: opts.body });
    return text(done ?? JSON.stringify(data, null, 2));
  } catch (e) {
    if (e instanceof ChiaApiError) {
      if (e.status === 401) return text("Chia session expired or was revoked. Disconnect and reconnect the Chia integration.", true);
      // Ordinary 4xx are for the caller; 422 means a tool sent a payload the API does not accept.
      if (e.status >= 500 || e.status === 422) reportApiError(e, method, path);
      return text(`Error ${e.status}: ${e.detail}`, true);
    }
    Sentry.captureException(e);
    return text(`Request failed: ${e instanceof Error ? e.message : String(e)}`, true);
  }
}

const g = (id: string) => `/api/v1/groups/${encodeURIComponent(id)}`;
const seg = encodeURIComponent;

export function createServer(): McpServer {
  const service = (getMcpAuthContext()?.props as Props | undefined)?.service;
  const server = new McpServer(
    { name: "Chia Expense Splitter", version: "2.0.0" },
    { instructions: service ? serviceInstructions(service) : INSTRUCTIONS },
  );
  const tool = server.registerTool.bind(server) as (
    name: string,
    cfg: { description: string; inputSchema?: Record<string, z.ZodType>; annotations?: Record<string, boolean> },
    cb: (args: any) => Promise<Result>,
  ) => void;
  const ro = { readOnlyHint: true };
  const destructive = { destructiveHint: true };

  // ── Account ──
  tool("whoami", { description: "Show the Chia account this integration is signed in as.", annotations: ro }, () => call("GET", "/api/v1/users/me"));

  // ── Groups ──
  tool("list_groups", { description: "List all expense groups the current user belongs to, with their balance in each group.", annotations: ro }, () =>
    call("GET", "/api/v1/groups"),
  );
  tool("get_group", { description: "Get details of a specific expense group.", inputSchema: { group_id: uuid("group") }, annotations: ro }, (a) =>
    call("GET", g(a.group_id)),
  );
  if (!service) {
    tool(
      "create_group",
      {
        description: "Create a new expense group.",
        inputSchema: {
          name: z.string().describe('Name of the group (e.g. "Trip to Paris", "Roommates").'),
          description: z.string().optional().describe("Optional description."),
          currency_code: z.string().default("USD").describe('Default currency code (e.g. "USD", "EUR", "VND"). Defaults to USD.'),
        },
      },
      (a) => call("POST", "/api/v1/groups", { body: compact({ name: a.name, description: a.description, currency_code: a.currency_code }) }),
    );
  }

  // ── Members ──
  tool("list_members", { description: "List all members of a group.", inputSchema: { group_id: uuid("group") }, annotations: ro }, (a) =>
    call("GET", `${g(a.group_id)}/members`),
  );
  if (!service) {
    const initialBalance = z
      .number()
      .optional()
      .describe("Starting balance for migration from other systems. Positive = the group owes them, negative = they owe the group. Not counted as a transaction.");
    tool(
      "add_member",
      {
        description: "Add a new placeholder member to a group (they can claim their account later via invite link).",
        inputSchema: { group_id: uuid("group"), display_name: z.string().describe("Name of the member to add."), initial_balance: initialBalance },
      },
      (a) => call("POST", `${g(a.group_id)}/members`, { body: compact({ display_name: a.display_name, initial_balance: a.initial_balance }) }),
    );
    tool(
      "update_member",
      {
        description: "Update a group member's name or initial balance.",
        inputSchema: { group_id: uuid("group"), member_id: uuid("member"), display_name: z.string().optional().describe("New display name."), initial_balance: initialBalance },
      },
      async (a) => {
        const body = compact({ display_name: a.display_name, initial_balance: a.initial_balance });
        if (!Object.keys(body).length) return text("No fields to update. Provide display_name or initial_balance.", true);
        return call("PATCH", `${g(a.group_id)}/members/${seg(a.member_id)}`, { body });
      },
    );
  }

  // ── Categories ──
  tool(
    "list_categories",
    { description: "List available expense categories for a group (system defaults plus custom categories).", inputSchema: { group_id: uuid("group") }, annotations: ro },
    (a) => call("GET", `${g(a.group_id)}/categories`),
  );

  // ── Expenses ──
  tool(
    "create_expense",
    {
      description: "Create an expense in a group. For equal splits, pass every included member ID with value=1.",
      inputSchema: {
        group_id: uuid("group"),
        description: z.string().describe('What the expense is for (e.g. "Dinner at restaurant").'),
        amount: z.number().positive().describe("Total amount of the expense."),
        paid_by: uuid("group member who paid"),
        category_id: uuid("expense category"),
        split_type: z.enum(["equal", "exact", "percentage", "shares"]).default("equal").describe("How to split. Defaults to equal."),
        splits: z
          .array(z.object({ group_member_id: z.string(), value: z.number() }))
          .default([])
          .describe("equal: value=1 per included member; exact: amount each owes; percentage: percent (sums to 100); shares: number of shares."),
        expense_date: z.string().optional().describe("Date in YYYY-MM-DD. Defaults to today (UTC)."),
        currency_code: z.string().optional().describe("Currency code if different from the group default."),
        exchange_rate: z.number().positive().optional().describe("Exchange rate to the group currency when using a different currency."),
        fund_deductions: z
          .array(z.object({ fund_id: z.string(), amount: z.number().positive() }))
          .optional()
          .describe("Partial amounts paid from group funds. Total cannot exceed the expense amount."),
      },
    },
    (a) =>
      call("POST", `${g(a.group_id)}/expenses`, {
        body: compact({
          description: a.description,
          amount: a.amount,
          paid_by: a.paid_by,
          category_id: a.category_id,
          split_type: a.split_type,
          date: a.expense_date ?? new Date().toISOString().slice(0, 10),
          splits: a.splits,
          currency_code: a.currency_code,
          exchange_rate: a.exchange_rate,
          fund_deductions: a.fund_deductions?.length ? a.fund_deductions : undefined,
        }),
      }),
  );
  tool(
    "list_expenses",
    {
      description: "List expenses in a group, newest first, with optional filters.",
      inputSchema: {
        group_id: uuid("group"),
        limit: limit(20),
        offset,
        category_id: z.string().optional().describe("Filter by category UUID."),
        member_id: z.string().optional().describe("Filter by member UUID."),
      },
      annotations: ro,
    },
    (a) => call("GET", `${g(a.group_id)}/expenses`, { query: { limit: a.limit, offset: a.offset, category_id: a.category_id, member_id: a.member_id } }),
  );
  tool(
    "get_expense",
    { description: "Get details of a specific expense including its splits.", inputSchema: { group_id: uuid("group"), expense_id: uuid("expense") }, annotations: ro },
    (a) => call("GET", `${g(a.group_id)}/expenses/${seg(a.expense_id)}`),
  );
  tool(
    "update_expense",
    {
      description:
        "Edit an existing expense. Pass only the fields to change; everything else stays as is. " +
        "To change how it is split, pass split_type and splits together (this replaces all existing splits). " +
        "Changing the amount, currency or rate alone re-applies the existing split.",
      inputSchema: {
        group_id: uuid("group"),
        expense_id: uuid("expense"),
        description: z.string().optional().describe("New description."),
        amount: z.number().positive().optional().describe("New total amount, in the expense currency."),
        paid_by: z.string().optional().describe("UUID of the group member who paid."),
        category_id: z.string().optional().describe("UUID of the expense category."),
        expense_date: z.string().optional().describe("Date in YYYY-MM-DD."),
        currency_code: z.string().optional().describe("New currency code."),
        exchange_rate: z.number().positive().optional().describe("New exchange rate to the group currency. Kept when only the amount changes."),
        split_type: z.enum(["equal", "exact", "percentage", "shares"]).optional().describe("New split type. Requires splits."),
        splits: z
          .array(z.object({ group_member_id: z.string(), value: z.number() }))
          .min(1)
          .optional()
          .describe(
            "New full list of splits. Requires split_type. equal: value=1 per included member; exact: amount each owes in the group currency, " +
              "after fund deductions; percentage: percent (sums to 100); shares: number of shares.",
          ),
        fund_deductions: z
          .array(z.object({ fund_id: z.string(), amount: z.number().positive() }))
          .optional()
          .describe("New full list of partial amounts paid from group funds. An empty list removes all of them."),
      },
    },
    async (a) => {
      if ((a.splits === undefined) !== (a.split_type === undefined)) return text("Provide both splits and split_type when changing splits.", true);
      const body = compact({
        description: a.description,
        amount: a.amount,
        paid_by: a.paid_by,
        category_id: a.category_id,
        date: a.expense_date,
        currency_code: a.currency_code,
        exchange_rate: a.exchange_rate,
        split_type: a.split_type,
        splits: a.splits,
        fund_deductions: a.fund_deductions,
      });
      if (!Object.keys(body).length) return text("No fields to update.", true);
      return call("PATCH", `${g(a.group_id)}/expenses/${seg(a.expense_id)}`, { body });
    },
  );
  tool(
    "delete_expense",
    { description: "Delete an expense from a group.", inputSchema: { group_id: uuid("group"), expense_id: uuid("expense") }, annotations: destructive },
    (a) => call("DELETE", `${g(a.group_id)}/expenses/${seg(a.expense_id)}`, {}, "Expense deleted successfully."),
  );

  // ── Balances & settlements ──
  tool(
    "get_balances",
    { description: "Get the current balance of each member in a group. Positive = owed money, negative = owes money.", inputSchema: { group_id: uuid("group") }, annotations: ro },
    (a) => call("GET", `${g(a.group_id)}/balances`),
  );
  tool(
    "get_suggested_settlements",
    { description: "Get optimized settlement suggestions that minimize the number of transfers needed to settle all debts.", inputSchema: { group_id: uuid("group") }, annotations: ro },
    (a) => call("GET", `${g(a.group_id)}/settlements/suggested`),
  );
  tool(
    "record_settlement",
    {
      description: "Record a settlement payment between two members.",
      inputSchema: {
        group_id: uuid("group"),
        from_member: uuid("member who is paying"),
        to_member: uuid("member who is receiving payment"),
        amount: z.number().positive().describe("Amount being settled."),
        description: z.string().optional().describe("Optional note about the settlement."),
      },
    },
    (a) =>
      call("POST", `${g(a.group_id)}/settlements`, {
        body: compact({ from_member: a.from_member, to_member: a.to_member, amount: a.amount, type: "settle_up", description: a.description }),
      }),
  );
  tool(
    "list_settlements",
    { description: "List settlement history for a group.", inputSchema: { group_id: uuid("group"), limit: limit(20), offset }, annotations: ro },
    (a) => call("GET", `${g(a.group_id)}/settlements`, { query: { limit: a.limit, offset: a.offset } }),
  );

  // ── Funds ──
  const f = (a: { group_id: string; fund_id: string }) => `${g(a.group_id)}/funds/${seg(a.fund_id)}`;
  tool(
    "list_funds",
    { description: "List all funds in a group with their current balance, holder, and transaction count.", inputSchema: { group_id: uuid("group") }, annotations: ro },
    (a) => call("GET", `${g(a.group_id)}/funds`),
  );
  tool(
    "get_fund",
    { description: "Get detailed info about a fund including balance, holder, and contributions by member.", inputSchema: { group_id: uuid("group"), fund_id: uuid("fund") }, annotations: ro },
    (a) => call("GET", f(a)),
  );
  tool(
    "create_fund",
    {
      description: "Create a new shared fund in a group.",
      inputSchema: {
        group_id: uuid("group"),
        name: z.string().describe('Name of the fund (e.g. "Quỹ tiền phạt").'),
        description: z.string().optional().describe("Optional description of the fund's purpose."),
        holder_id: z.string().optional().describe("UUID of the member who holds the fund. Defaults to the creator."),
      },
    },
    (a) => call("POST", `${g(a.group_id)}/funds`, { body: compact({ name: a.name, description: a.description, holder_id: a.holder_id }) }),
  );
  tool(
    "update_fund",
    {
      description: "Update a fund's name, description, holder, or active status.",
      inputSchema: {
        group_id: uuid("group"),
        fund_id: uuid("fund"),
        name: z.string().optional(),
        description: z.string().optional(),
        holder_id: z.string().optional().describe("UUID of the new holder (logs a holder_change transaction)."),
        is_active: z.boolean().optional().describe("false closes the fund, true reopens it."),
      },
    },
    async (a) => {
      const body = compact({ name: a.name, description: a.description, holder_id: a.holder_id, is_active: a.is_active });
      if (!Object.keys(body).length) return text("No fields to update.", true);
      return call("PATCH", f(a), { body });
    },
  );
  // Closing needs the owner or admin role; the service account is a plain member.
  if (!service) {
    tool(
      "close_fund",
      { description: "Close a fund (soft delete). No new transactions can be added to a closed fund.", inputSchema: { group_id: uuid("group"), fund_id: uuid("fund") }, annotations: destructive },
      (a) => call("DELETE", f(a), {}, "Fund closed successfully."),
    );
  }
  for (const [name, type, verb] of [
    ["contribute_to_fund", "contribute", "contribution to"],
    ["withdraw_from_fund", "withdraw", "withdrawal from"],
  ] as const) {
    tool(
      name,
      {
        description: `Record a ${verb} a fund.`,
        inputSchema: {
          group_id: uuid("group"),
          fund_id: uuid("fund"),
          amount: z.number().positive().describe("Amount (must be positive)."),
          member_id: uuid(type === "contribute" ? "member who contributed" : "member who received the withdrawal"),
          note: z.string().optional().describe("Optional note."),
        },
      },
      (a) => call("POST", `${f(a)}/transactions`, { body: compact({ type, amount: a.amount, member_id: a.member_id, note: a.note }) }),
    );
  }
  tool(
    "list_fund_transactions",
    {
      description: "List transaction history for a fund (contributions, withdrawals, expenses, holder changes).",
      inputSchema: { group_id: uuid("group"), fund_id: uuid("fund"), limit: limit(50), offset },
      annotations: ro,
    },
    (a) => call("GET", `${f(a)}/transactions`, { query: { limit: a.limit, offset: a.offset } }),
  );
  tool(
    "delete_fund_transaction",
    {
      description: "Delete a fund transaction (only contribute/withdraw, not expense-linked or holder changes).",
      inputSchema: { group_id: uuid("group"), fund_id: uuid("fund"), transaction_id: uuid("transaction") },
      annotations: destructive,
    },
    (a) => call("DELETE", `${f(a)}/transactions/${seg(a.transaction_id)}`, {}, "Transaction deleted successfully."),
  );

  // ── Reports ──
  tool(
    "get_group_summary",
    { description: "Get a spending summary for a group: total spent, per-member totals, and per-category breakdown.", inputSchema: { group_id: uuid("group") }, annotations: ro },
    (a) => call("GET", `${g(a.group_id)}/reports/summary`),
  );
  tool(
    "get_member_report",
    {
      description: "Get a detailed spending report for a member: what they paid and owe, broken down by category.",
      inputSchema: { group_id: uuid("group"), member_id: uuid("member") },
      annotations: ro,
    },
    (a) => call("GET", `${g(a.group_id)}/reports/member/${seg(a.member_id)}`),
  );

  return server;
}
