import { toast, confirmDialog } from "@/lib/feedback";
import { Fragment, useState, useEffect, useRef } from "react";
import { copyText } from "@/native";
import { useParams, Link, useNavigate, useLocation } from "react-router-dom";
import { useTranslation } from "react-i18next";
import {
  Plus, Share2, Settings, ArrowLeft, Check, BarChart3, Pencil, Trash2,
  ArrowLeftRight, Landmark, UserPlus, ImageIcon,
  ArrowRight, X, Search, Filter, ChevronDown, ChevronRight, Gift,
} from "lucide-react";
import { getGroup } from "@/api/groups";
import { listExpenses, deleteExpense } from "@/api/expenses";
import { getBalances, createDistribution, createSettlement, updateSettlement, listSettlements, getSuggestedSettlements } from "@/api/settlements";
import { listGroupCategories } from "@/api/categories";
import { listMembers, addMember } from "@/api/members";
import { listGroupPaymentMethods, listMyPaymentMethods, enablePaymentMethodInGroup } from "@/api/paymentMethods";
import { listFunds, createFund } from "@/api/funds";
import type { Group, GroupMember, Expense, Balance, Settlement, SuggestedSettlement, Category, GroupPaymentMethod, Fund } from "@/types";
import MoneyInput from "@/components/MoneyInput";
import LoadError from "@/components/LoadError";
import PaymentInfoModal from "@/components/PaymentInfoModal";
import PaymentMethodCards from "@/components/PaymentMethodCards";
import { formatCurrency, formatNumber } from "@/utils/currency";
import { formatDate, formatDateCompact, formatDateWithWeekday, parseDay, relativeDay, toDayKey } from "@/utils/date";
import { cn } from "@/lib/utils";
import { useAuthStore } from "@/store/authStore";

type Tab = "expenses" | "balances" | "settlements" | "funds";

const PAGE_SIZE = 20;

function groupExpensesByDate(
  expenses: Expense[],
  dayLabel: (date: string) => string,
): { date: string; label: string; expenses: Expense[] }[] {
  const groups: { date: string; label: string; expenses: Expense[] }[] = [];
  let currentDate = "";
  for (const expense of expenses) {
    const dateKey = toDayKey(parseDay(expense.date));
    if (dateKey !== currentDate) {
      currentDate = dateKey;
      groups.push({ date: dateKey, label: dayLabel(expense.date), expenses: [] });
    }
    groups[groups.length - 1].expenses.push(expense);
  }
  return groups;
}

/** Searchable member dropdown used in the transfer modal */
function MemberSearchSelect({
  value,
  onChange,
  members,
  placeholder,
  excludeId,
}: {
  value: string;
  onChange: (id: string) => void;
  members: GroupMember[];
  placeholder: string;
  excludeId?: string;
}) {
  const { t } = useTranslation("group");
  const [search, setSearch] = useState("");
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  const selected = members.find((m) => m.id === value);
  const filtered = members
    .filter((m) => m.id !== excludeId)
    .filter((m) => m.display_name.toLowerCase().includes(search.toLowerCase()));

  useEffect(() => {
    function handleClick(e: MouseEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    }
    document.addEventListener("mousedown", handleClick);
    return () => document.removeEventListener("mousedown", handleClick);
  }, []);

  return (
    <div ref={ref} className="relative">
      <div className="relative">
        <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-outline" />
        <input
          type="text"
          value={open ? search : selected ? selected.display_name : ""}
          onChange={(e) => { setSearch(e.target.value); if (!open) setOpen(true); }}
          onFocus={() => { setOpen(true); setSearch(""); }}
          placeholder={selected ? selected.display_name : placeholder}
          className="w-full bg-surface-container-high/50 border-0 rounded-xl pl-9 pr-8 py-2.5 text-sm text-on-surface focus:outline-none focus:ring-2 focus:ring-primary hover:bg-surface-container transition-colors"
        />
        <ChevronDown size={14} className="absolute right-3 top-1/2 -translate-y-1/2 text-outline" />
      </div>
      {open && (
        <div className="absolute z-10 mt-1 w-full bg-surface-container-lowest rounded-xl shadow-editorial-xl border border-outline-variant/10 max-h-48 overflow-y-auto">
          {filtered.length === 0 ? (
            <p className="px-3 py-2 text-sm text-outline">{t("no_results")}</p>
          ) : (
            filtered.map((m) => (
              <button
                key={m.id}
                onClick={() => { onChange(m.id); setSearch(""); setOpen(false); }}
                className={cn(
                  "w-full text-left px-3 py-2 text-sm hover:bg-surface-container transition-colors",
                  m.id === value ? "text-primary font-semibold" : "text-on-surface"
                )}
              >
                {m.display_name}
              </button>
            ))
          )}
        </div>
      )}
    </div>
  );
}

export default function GroupView() {
  const { groupId } = useParams<{ groupId: string }>();
  const navigate = useNavigate();
  const location = useLocation();
  const { t } = useTranslation("group");

  const [group, setGroup] = useState<Group | null>(null);
  const [expenses, setExpenses] = useState<Expense[]>([]);
  const [balances, setBalances] = useState<Balance[]>([]);
  const [settlements, setSettlements] = useState<Settlement[]>([]);
  const [categories, setCategories] = useState<Category[]>([]);
  const [members, setMembers] = useState<GroupMember[]>([]);
  const [groupPMs, setGroupPMs] = useState<GroupPaymentMethod[]>([]);
  const [suggestedSettlements, setSuggestedSettlements] = useState<SuggestedSettlement[]>([]);
  const [showSuggestions, setShowSuggestions] = useState(false);
  const [funds, setFunds] = useState<Fund[]>([]);
  const [showCreateFund, setShowCreateFund] = useState(false);
  const [newFundName, setNewFundName] = useState("");
  const [newFundDescription, setNewFundDescription] = useState("");
  const [newFundHolder, setNewFundHolder] = useState("");
  const [paymentInfoMemberId, setPaymentInfoMemberId] = useState<string | null>(null);
  const [paymentInfoAmount, setPaymentInfoAmount] = useState<number | undefined>(undefined);
  const [tab, setTab] = useState<Tab>("expenses");

  // Transfer/settle modal
  const [showTransfer, setShowTransfer] = useState(false);
  const [transferFrom, setTransferFrom] = useState("");
  const [transferTo, setTransferTo] = useState("");
  const [transferAmount, setTransferAmount] = useState("");
  const [transferNote, setTransferNote] = useState("");
  const [transferring, setTransferring] = useState(false);
  const [transferType, setTransferType] = useState<"transfer" | "settle_up" | "gift">("transfer");
  const [editingSettlementId, setEditingSettlementId] = useState<string | null>(null);
  const [showGiveMoney, setShowGiveMoney] = useState(false);
  const [giftFrom, setGiftFrom] = useState("");
  const [giftRecipients, setGiftRecipients] = useState<string[]>([]);
  const [giftAmount, setGiftAmount] = useState("");
  const [giftAmountMode, setGiftAmountMode] = useState<"per_recipient" | "total">("per_recipient");
  const [giftNote, setGiftNote] = useState("");
  const [givingMoney, setGivingMoney] = useState(false);
  const [loading, setLoading] = useState(true);
  const [copied, setCopied] = useState(false);

  // Add member modal
  const [showAddMember, setShowAddMember] = useState(false);
  const [newMemberName, setNewMemberName] = useState("");
  const [addingMember, setAddingMember] = useState(false);

  const currentUser = useAuthStore((s) => s.user);

  // Filters
  const [filterCategory, setFilterCategory] = useState("");
  const [filterPaidBy, setFilterPaidBy] = useState("");
  const [filterOpen, setFilterOpen] = useState(false);

  // Balances tab sorting
  type BalanceSort = "name_asc" | "name_desc" | "balance_desc" | "balance_asc";
  const [balanceSort, setBalanceSort] = useState<BalanceSort>("name_asc");

  // Infinite scroll (server-side pagination)
  const [expensesHasMore, setExpensesHasMore] = useState(true);
  const [loadingMoreExpenses, setLoadingMoreExpenses] = useState(false);
  const [loadMoreFailed, setLoadMoreFailed] = useState(false);
  const [creatingFund, setCreatingFund] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const loadMoreRef = useRef<HTMLDivElement>(null);
  // Identifies the list on screen: the filter it was loaded with and the next server offset.
  // Replaced on every first-page load, so a page requested for an older list is dropped.
  const expenseListRef = useRef({ filter: "", offset: 0 });
  const [firstPageRetry, setFirstPageRetry] = useState(0);
  const filterKey = `${filterCategory}|${filterPaidBy}`;

  function showFirstPage(exp: Expense[]) {
    expenseListRef.current = { filter: filterKey, offset: exp.length };
    setExpenses(exp);
    setExpensesHasMore(exp.length === PAGE_SIZE);
    setLoadMoreFailed(false);
  }

  useEffect(() => {
    if (!groupId) return;
    loadAll();
  }, [groupId]);

  // Re-fetch first page from server when filters change
  useEffect(() => {
    if (!groupId || loading) return;
    let cancelled = false;
    (async () => {
      try {
        const exp = await listExpenses(groupId, {
          limit: PAGE_SIZE,
          offset: 0,
          category_id: filterCategory || undefined,
          member_id: filterPaidBy || undefined,
        });
        if (cancelled) return;
        showFirstPage(exp);
      } catch {
        if (cancelled) return;
        // The rows on screen belong to the previous filter: offer a retry instead of paging them
        setExpensesHasMore(true);
        setLoadMoreFailed(true);
        toast.error(t("failed_to_load", { ns: "common" }));
      }
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filterCategory, filterPaidBy, firstPageRetry]);

  async function loadMoreExpenses() {
    if (!groupId || loadingMoreExpenses || !expensesHasMore || loadMoreFailed) return;
    const list = expenseListRef.current;
    if (list.filter !== filterKey) return; // first page for the new filter is still loading
    setLoadingMoreExpenses(true);
    try {
      const next = await listExpenses(groupId, {
        limit: PAGE_SIZE,
        offset: list.offset,
        category_id: filterCategory || undefined,
        member_id: filterPaidBy || undefined,
      });
      if (expenseListRef.current !== list) return;
      list.offset += next.length;
      setExpenses((prev) => {
        const seen = new Set(prev.map((e) => e.id));
        const merged = [...prev];
        for (const e of next) if (!seen.has(e.id)) merged.push(e);
        return merged;
      });
      setExpensesHasMore(next.length === PAGE_SIZE);
    } catch {
      // Stop the observer from retrying in a loop; the user gets an explicit retry button
      if (expenseListRef.current === list) setLoadMoreFailed(true);
    } finally {
      setLoadingMoreExpenses(false);
    }
  }

  // Escape closes whichever modal is open
  useEffect(() => {
    if (!showGiveMoney && !showTransfer && !showCreateFund && !showAddMember) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      setShowGiveMoney(false);
      setShowTransfer(false);
      setShowCreateFund(false);
      setShowAddMember(false);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [showGiveMoney, showTransfer, showCreateFund, showAddMember]);

  function retryLoadMore() {
    setLoadMoreFailed(false);
    if (expenseListRef.current.filter !== filterKey) setFirstPageRetry((n) => n + 1);
  }

  // IntersectionObserver for infinite scroll. Must re-run whenever the sentinel can be remounted
  // (loading, tab) and whenever loadMoreExpenses would see different data (list, filters).
  useEffect(() => {
    const el = loadMoreRef.current;
    if (!el) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries[0].isIntersecting) {
          loadMoreExpenses();
        }
      },
      { threshold: 0.1 }
    );
    observer.observe(el);
    return () => observer.disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, loading, expenses, expensesHasMore, loadingMoreExpenses, loadMoreFailed, filterCategory, filterPaidBy]);

  async function loadAll() {
    if (!groupId) return;
    setLoading(true);
    setLoadFailed(false);
    setLoadMoreFailed(false);
    try {
      const [g, exp, bal, set, cats, mem, pms, fds, suggested] = await Promise.all([
        getGroup(groupId),
        listExpenses(groupId, {
          limit: PAGE_SIZE,
          offset: 0,
          category_id: filterCategory || undefined,
          member_id: filterPaidBy || undefined,
        }),
        getBalances(groupId),
        listSettlements(groupId),
        listGroupCategories(groupId),
        listMembers(groupId),
        listGroupPaymentMethods(groupId),
        listFunds(groupId),
        getSuggestedSettlements(groupId).catch(() => [] as SuggestedSettlement[]),
      ]);
      setGroup(g);
      showFirstPage(exp);
      setBalances(bal);
      setSettlements(set);
      setCategories(cats);
      setMembers(mem);
      setGroupPMs(pms);
      setFunds(fds);
      setSuggestedSettlements(suggested);

      // Auto-enable first payment method if user has none in this group
      const myMember = mem.find((m) => m.user_id === currentUser?.id);
      if (myMember && pms.filter((pm) => pm.member_id === myMember.id).length === 0) {
        try {
          const profilePMs = await listMyPaymentMethods();
          if (profilePMs.length > 0) {
            const enabled = await enablePaymentMethodInGroup(groupId, profilePMs[0].id);
            setGroupPMs((prev) => [...prev, enabled]);
          }
        } catch { /* silently ignore */ }
      }
    } catch {
      setLoadFailed(true);
      // Data already on screen (e.g. refresh after an action) → keep it, just tell the user
      if (group) toast.error(t("failed_to_load", { ns: "common" }));
    } finally {
      setLoading(false);
    }
  }

  function copyInviteCode() {
    if (!group) return;
    const link = `${window.location.origin}${import.meta.env.BASE_URL}join/${group.invite_code}`;
    copyText(link)
      .then(() => {
        setCopied(true);
        setTimeout(() => setCopied(false), 2000);
      })
      .catch(() => toast.info(link));
  }

  async function handleDeleteExpense(expenseId: string) {
    if (!groupId) return;
    if (!await confirmDialog({ message: t("expenses.confirm_delete"), destructive: true })) return;
    try {
      await deleteExpense(groupId, expenseId);
      setExpenses((prev) => prev.filter((e) => e.id !== expenseId));
      expenseListRef.current.offset -= 1; // later rows moved up by one on the server too
    } catch {
      toast.error(t("expenses.failed_delete"));
    }
  }

  // Open transfer modal if navigated with state
  useEffect(() => {
    if ((location.state as { openTransfer?: boolean })?.openTransfer) {
      openTransferModal("transfer");
      // Clear state so it doesn't re-open on refresh
      window.history.replaceState({}, "");
    }
  }, [location.state]);

  // "Settle balance" from member analytics: once data is loaded, open the suggested
  // settlement that involves that member, or fall back to the Balances tab.
  const settleMemberId = (location.state as { settleMember?: string } | null)?.settleMember;
  useEffect(() => {
    if (!settleMemberId || loading) return;
    const s = suggestedSettlements.find((x) => x.from_member === settleMemberId || x.to_member === settleMemberId);
    if (s) openTransferModal("settle_up", s.from_member, s.to_member, s.amount);
    else setTab("balances");
    window.history.replaceState({}, "");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settleMemberId, loading]);

  function openTransferModal(type: "transfer" | "settle_up" | "gift", from?: string, to?: string, amount?: number, settlementId?: string, note?: string) {
    setTransferType(type);
    setTransferFrom(from ?? myMemberId ?? "");
    setTransferTo(to ?? "");
    setTransferAmount(amount ? String(amount) : "");
    setTransferNote(note ?? "");
    setEditingSettlementId(settlementId ?? null);
    setShowTransfer(true);
  }

  async function handleTransfer() {
    if (!groupId || !transferFrom || !transferTo || !transferAmount) return;
    if (transferFrom === transferTo) { toast.error(t("transfer_modal.cannot_same_person")); return; }
    setTransferring(true);
    try {
      if (editingSettlementId) {
        await updateSettlement(groupId, editingSettlementId, {
          from_member: transferFrom,
          to_member: transferTo,
          amount: parseFloat(transferAmount),
          description: transferNote || null,
          type: transferType,
        });
      } else {
        await createSettlement(groupId, {
          from_member: transferFrom,
          to_member: transferTo,
          amount: parseFloat(transferAmount),
          description: transferNote || null,
          type: transferType === "gift" ? "transfer" : transferType,
        });
      }
      setShowTransfer(false);
      setTransferFrom(""); setTransferTo(""); setTransferAmount(""); setTransferNote("");
      setEditingSettlementId(null);
      await loadAll();
    } catch { toast.error(editingSettlementId ? t("transfer_modal.failed_update") : t("transfer_modal.failed_record")); }
    finally { setTransferring(false); }
  }

  function openGiveMoneyModal() {
    setGiftFrom(myMemberId ?? "");
    setGiftRecipients([]);
    setGiftAmount("");
    setGiftAmountMode("per_recipient");
    setGiftNote("");
    setShowGiveMoney(true);
  }

  async function handleGiveMoney() {
    if (!groupId || !giftFrom || giftRecipients.length === 0 || !giftAmount) return;
    setGivingMoney(true);
    try {
      await createDistribution(groupId, {
        from_member: giftFrom,
        recipient_ids: giftRecipients,
        amount: parseFloat(giftAmount),
        amount_mode: giftAmountMode,
        description: giftNote || null,
      });
      setShowGiveMoney(false);
      await loadAll();
    } catch {
      toast.error(t("give_money_modal.failed_record"));
    } finally {
      setGivingMoney(false);
    }
  }

  function getMemberPaymentMethods(memberId: string) {
    return groupPMs.filter((pm) => pm.member_id === memberId);
  }

  function getCategoryIcon(categoryId: string) {
    return categories.find((c) => c.id === categoryId)?.icon ?? "📦";
  }

  // Find the current user's member ID in this group
  const myMemberId = members.find((m) => m.user_id === currentUser?.id)?.id;


  // Server-side filtering — `expenses` already reflects active filters
  const filteredExpenses = expenses;
  const visibleExpenses = filteredExpenses;
  const hasMore = expensesHasMore;

  // Computed balance summaries — relative to current user
  const myBalance = myMemberId ? Number(balances.find((b) => b.member_id === myMemberId)?.balance ?? 0) : 0;

  // Suggested settlements involving the current user
  const mySuggestions = myMemberId
    ? suggestedSettlements.filter((s) => s.from_member === myMemberId || s.to_member === myMemberId)
    : [];


  if (loading) {
    return (
      <div className="animate-pulse space-y-4">
        <div className="h-8 bg-surface-container-high rounded w-1/3" />
        <div className="h-4 bg-surface-container rounded w-1/4" />
      </div>
    );
  }

  if (!group) return loadFailed ? <LoadError onRetry={loadAll} showBack /> : null;

  const dateGroups = groupExpensesByDate(visibleExpenses, (d) => {
    const rel = relativeDay(d);
    return rel ? t(`relative_time.${rel}`, { ns: "common" }) : formatDateWithWeekday(d);
  });

  return (
    <div className="space-y-6">
      {/* ── Header ── */}
      <div className="flex items-start justify-between gap-2">
        <div className="flex items-center gap-3 min-w-0">
          <button aria-label={t("back", { ns: "common" })}
            onClick={() => navigate("/dashboard")}
            className="p-2 text-on-surface-variant hover:text-on-surface hover:bg-surface-container rounded-full transition-colors"
          >
            <ArrowLeft size={20} />
          </button>
          <div className="min-w-0">
            <h1 className="text-xl font-bold text-on-surface break-words line-clamp-2">{group.name}</h1>
            <div className="flex items-center gap-2 mt-0.5 flex-wrap">
              <span className="text-xs text-on-surface-variant">{group.member_count != null ? t("members_count", { count: group.member_count, n: formatNumber(group.member_count) }) : ""}</span>
              <span className="text-outline">·</span>
              <span className="text-xs font-medium text-outline">{group.currency_code}</span>
              {group.created_at && (
                <>
                  <span className="text-outline">·</span>
                  <span className="text-xs text-outline">{t("created")} {formatDate(group.created_at)}</span>
                </>
              )}
            </div>
          </div>
        </div>

        <div className="flex items-center flex-shrink-0">
          <button
            onClick={() => setShowAddMember(true)}
            className="p-2 text-on-surface-variant hover:text-on-surface hover:bg-surface-container rounded-full transition-colors"
            title={t("add_member")} aria-label={t("add_member")}
          >
            <UserPlus size={18} />
          </button>
          <button
            onClick={copyInviteCode}
            className="p-2 text-on-surface-variant hover:text-on-surface hover:bg-surface-container rounded-full transition-colors"
            title={copied ? t("copied") : t("share_invite_link")} aria-label={copied ? t("copied") : t("share_invite_link")}
          >
            {copied ? <Check size={18} className="text-primary" /> : <Share2 size={18} />}
          </button>
          <Link
            to={`/groups/${groupId}/reports`}
            className="p-2 text-on-surface-variant hover:text-on-surface hover:bg-surface-container rounded-full transition-colors"
            title={t("reports", { ns: "common" })} aria-label={t("reports", { ns: "common" })}
          >
            <BarChart3 size={18} />
          </Link>
          <Link
            to={`/groups/${groupId}/settings`}
            className="p-2 text-on-surface-variant hover:text-on-surface hover:bg-surface-container rounded-full transition-colors"
            title={t("settings.title")} aria-label={t("settings.title")}
          >
            <Settings size={18} />
          </Link>
        </div>
      </div>

      {/* ── Balance Summary Card ── */}
      <div className="bg-surface-container-lowest rounded-2xl shadow-editorial p-4">
        <div className="flex items-center justify-between">
          <div>
            <p className="text-[11px] font-medium text-on-surface-variant uppercase tracking-wide mb-1">
              {myBalance < 0 ? t("you_owe") : t("your_balance")}
            </p>
            <p className={cn("text-lg font-bold", myBalance > 0 ? "text-primary" : myBalance < 0 ? "text-error" : "text-outline")}>
              {myBalance > 0 ? "+" : ""}{formatCurrency(Math.abs(myBalance), group.currency_code)}
            </p>
          </div>
          {mySuggestions.length > 0 && (
            <button
              onClick={() => setShowSuggestions(!showSuggestions)}
              className="flex items-center gap-1 text-xs font-medium text-primary hover:text-primary-dim transition-colors"
            >
              {t("suggested_settlements.title")}
              <ChevronRight size={14} className={cn("transition-transform", showSuggestions && "rotate-90")} />
            </button>
          )}
        </div>
        {showSuggestions && mySuggestions.length > 0 && (
          <div className="mt-3 pt-3 border-t border-outline-variant/10 space-y-2">
            {mySuggestions.map((s, i) => {
              const youPay = s.from_member === myMemberId;
              return (
                <div
                  key={i}
                  className="flex items-center justify-between gap-2 bg-surface-container/50 rounded-xl px-3 py-2"
                >
                  <div className="flex items-center gap-1.5 text-xs min-w-0">
                    <span className={cn("font-semibold truncate", youPay ? "text-error" : "text-primary")}>
                      {youPay ? t("suggested_settlements.you") : s.from_member_name}
                    </span>
                    <ArrowRight size={10} className="text-outline flex-shrink-0" />
                    <span className={cn("font-semibold truncate", !youPay ? "text-error" : "text-primary")}>
                      {!youPay ? t("suggested_settlements.you") : s.to_member_name}
                    </span>
                    <span className="font-bold text-on-surface ml-1 flex-shrink-0">
                      {formatCurrency(s.amount, group.currency_code)}
                    </span>
                  </div>
                  <button
                    onClick={() => openTransferModal("settle_up", s.from_member, s.to_member, s.amount)}
                    className="flex-shrink-0 text-xs font-medium bg-primary hover:bg-primary-dim text-on-primary px-3.5 py-2 rounded-full transition-colors"
                  >
                    {t("suggested_settlements.settle")}
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* ── Onboarding CTA (empty group) ── */}
      {members.length <= 1 && expenses.length === 0 && (
        <div className="bg-primary-container/20 border border-primary-container/40 rounded-2xl p-5 text-center space-y-3">
          <div className="text-4xl">👋</div>
          <p className="font-semibold text-on-surface">{t("get_started")}</p>
          <p className="text-sm text-on-surface-variant">{t("get_started_subtitle")}</p>
          <div className="flex items-center justify-center gap-3 pt-1">
            <button
              onClick={() => setShowAddMember(true)}
              className="flex items-center gap-2 bg-primary hover:bg-primary-dim text-on-primary font-medium px-5 py-2.5 rounded-full text-sm transition-colors"
            >
              <UserPlus size={16} />
              {t("add_member")}
            </button>
            <button
              onClick={copyInviteCode}
              className="flex items-center gap-2 bg-surface-container-lowest hover:bg-surface-container text-on-surface font-medium px-5 py-2.5 rounded-full text-sm transition-colors shadow-editorial"
            >
              {copied ? <Check size={16} className="text-primary" /> : <Share2 size={16} />}
              {copied ? t("copied") : t("share_link")}
            </button>
          </div>
        </div>
      )}

      {/* ── Tab Navigation ── */}
      <div className="flex gap-1 bg-surface-container rounded-full p-1">
        {(["expenses", "balances", "settlements", "funds"] as Tab[]).map((tabKey) => (
          <button
            key={tabKey}
            onClick={() => setTab(tabKey)}
            className={cn(
              "flex-1 py-2 rounded-full text-sm font-medium capitalize transition-colors",
              tab === tabKey
                ? "bg-primary text-on-primary shadow-editorial"
                : "text-on-surface-variant hover:text-on-surface hover:bg-surface-container/50"
            )}
          >
            {t(`tabs.${tabKey}`)}
          </button>
        ))}
      </div>

      {/* ══════════════════════════════════════════════════════════
          EXPENSES TAB
         ══════════════════════════════════════════════════════════ */}
      {tab === "expenses" && (
        <div className="space-y-4">
          {/* Action row */}
          {/* Filters + Actions row */}
          <div className="flex items-center gap-2">
            {/* Mobile: filter toggle button */}
            <div className="relative md:hidden">
              <button aria-label={t("filter", { ns: "common" })}
                onClick={() => setFilterOpen(!filterOpen)}
                className={cn(
                  "flex items-center justify-center w-10 h-10 rounded-full transition-colors",
                  (filterCategory || filterPaidBy)
                    ? "bg-primary-container/20 text-primary"
                    : "bg-surface-container text-outline hover:text-on-surface-variant"
                )}
              >
                <Filter size={15} />
                {(filterCategory || filterPaidBy) && (
                  <span className="absolute -top-0.5 -right-0.5 w-2.5 h-2.5 bg-primary rounded-full" />
                )}
              </button>
              {filterOpen && (
                <>
                  <div className="fixed inset-0 z-30" onClick={() => setFilterOpen(false)} />
                  <div className="absolute top-full left-0 mt-2 z-40 bg-surface-container-lowest rounded-xl shadow-editorial-xl p-3 space-y-2 min-w-56">
                    <select
                      value={filterCategory}
                      onChange={(e) => setFilterCategory(e.target.value)}
                      className="w-full bg-surface-container-high/50 border-0 rounded-lg px-3 py-2 text-xs text-on-surface focus:outline-none focus:ring-2 focus:ring-primary"
                    >
                      <option value="">{t("filter.all_categories")}</option>
                      {categories.map((c) => (
                        <option key={c.id} value={c.id}>{c.icon} {c.name}</option>
                      ))}
                    </select>
                    <select
                      value={filterPaidBy}
                      onChange={(e) => setFilterPaidBy(e.target.value)}
                      className="w-full bg-surface-container-high/50 border-0 rounded-lg px-3 py-2 text-xs text-on-surface focus:outline-none focus:ring-2 focus:ring-primary"
                    >
                      <option value="">{t("filter.all_members")}</option>
                      {members.map((m) => (
                        <option key={m.id} value={m.id}>{m.display_name}</option>
                      ))}
                    </select>
                    {(filterCategory || filterPaidBy) && (
                      <button
                        onClick={() => { setFilterCategory(""); setFilterPaidBy(""); }}
                        className="w-full text-xs text-primary font-medium py-1.5 rounded-lg hover:bg-primary-container/20 transition-colors"
                      >
                        {t("filter.clear")}
                      </button>
                    )}
                  </div>
                </>
              )}
            </div>

            {/* Desktop: inline filters */}
            <div className="hidden md:flex items-center gap-2">
              <Filter size={14} className="text-outline flex-shrink-0" />
              <select
                value={filterCategory}
                onChange={(e) => setFilterCategory(e.target.value)}
                className="bg-surface-container-high/50 border-0 rounded-full px-3 py-1.5 text-xs text-on-surface focus:outline-none focus:ring-2 focus:ring-primary hover:bg-surface-container transition-colors appearance-none cursor-pointer"
              >
                <option value="">{t("filter.all_categories")}</option>
                {categories.map((c) => (
                  <option key={c.id} value={c.id}>{c.icon} {c.name}</option>
                ))}
              </select>
              <select
                value={filterPaidBy}
                onChange={(e) => setFilterPaidBy(e.target.value)}
                className="bg-surface-container-high/50 border-0 rounded-full px-3 py-1.5 text-xs text-on-surface focus:outline-none focus:ring-2 focus:ring-primary hover:bg-surface-container transition-colors appearance-none cursor-pointer"
              >
                <option value="">{t("filter.all_members")}</option>
                {members.map((m) => (
                  <option key={m.id} value={m.id}>{m.display_name}</option>
                ))}
              </select>
              {(filterCategory || filterPaidBy) && (
                <button
                  onClick={() => { setFilterCategory(""); setFilterPaidBy(""); }}
                  className="text-xs text-primary hover:text-primary-dim font-medium px-2 py-1 rounded-full hover:bg-primary-container/20 transition-colors"
                >
                  {t("filter.clear")}
                </button>
              )}
            </div>

            {/* Actions — always visible, pushed right */}
            <div className="flex items-center gap-2 ml-auto">
              <button
                onClick={openGiveMoneyModal}
                className="flex items-center gap-2 bg-surface-container hover:bg-surface-container-high text-on-surface font-medium px-4 py-2 rounded-full text-sm transition-colors"
              >
                <Gift size={16} />
                <span className="hidden sm:inline">{t("actions.give_money")}</span>
              </button>
              <button
                onClick={() => openTransferModal("transfer")}
                className="flex items-center gap-2 bg-surface-container hover:bg-surface-container-high text-on-surface font-medium px-4 py-2 rounded-full text-sm transition-colors"
              >
                <ArrowLeftRight size={16} />
                <span className="hidden sm:inline">{t("actions.transfer")}</span>
              </button>
              <Link
                to={`/groups/${groupId}/add-expense`}
                className="flex items-center gap-2 bg-primary hover:bg-primary-dim text-on-primary font-medium px-4 py-2 rounded-full text-sm transition-colors"
              >
                <Plus size={16} />
                <span className="hidden sm:inline">{t("actions.add_expense")}</span>
              </Link>
            </div>
          </div>

          {/* Expense list */}
          {filteredExpenses.length === 0 ? (
            <div className="bg-surface-container-lowest rounded-2xl shadow-editorial py-16 text-center">
              <div className="text-5xl mb-4">🧾</div>
              <p className="font-semibold text-on-surface text-base">
                {expenses.length === 0 ? t("expenses.empty_title") : t("expenses.filtered_empty_title")}
              </p>
              <p className="text-sm text-on-surface-variant mt-1">
                {expenses.length === 0 ? t("expenses.empty_subtitle") : t("expenses.filtered_empty_subtitle")}
              </p>
            </div>
          ) : (
            /* ── Expense table ── */
            <div className="bg-surface-container-lowest rounded-2xl shadow-editorial overflow-hidden">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-outline-variant/10 text-left text-[11px] text-on-surface-variant uppercase tracking-wider">
                    <th className="px-3 sm:px-4 py-3 font-medium w-full">{t("expense_table.expense")}</th>
                    <th className="px-4 py-3 font-medium hidden sm:table-cell">{t("expense_table.paid_by")}</th>
                    <th className="px-4 py-3 font-medium hidden sm:table-cell">{t("expense_table.date")}</th>
                    <th className="px-2 sm:px-4 py-3 font-medium text-right">{t("expense_table.amount")}</th>
                    <th className="px-1 sm:px-4 py-3"></th>
                  </tr>
                </thead>
                <tbody>
                  {dateGroups.map((dg) => (
                    <Fragment key={dg.date}>
                      <tr>
                        <td colSpan={5} className="px-4 pt-4 pb-1">
                          <p className="text-[11px] font-semibold text-on-surface-variant uppercase tracking-wider">{dg.label}</p>
                        </td>
                      </tr>
                      {dg.expenses.map((expense) => (
                        <tr
                          key={expense.id}
                          className="border-b border-outline-variant/5 last:border-0 hover:bg-surface-container/40 transition-colors"
                        >
                          <td className="px-3 sm:px-4 py-3 max-w-0 w-full">
                            <div className="flex items-start gap-2.5 min-w-0">
                              <span className="text-base flex-shrink-0 leading-5">{getCategoryIcon(expense.category_id)}</span>
                              <Link to={`/groups/${groupId}/expenses/${expense.id}/edit`} title={expense.description} className="font-medium text-on-surface leading-5 break-words [overflow-wrap:anywhere] hover:text-primary transition-colors min-w-0">{expense.description}</Link>
                              {expense.receipt_url && (
                                <span title={t("has_receipt")} aria-label={t("has_receipt")} role="img"><ImageIcon size={12} className="text-outline flex-shrink-0" /></span>
                              )}
                              {expense.splits[0]?.split_type && (
                                <span className="hidden sm:inline text-[10px] bg-surface-container text-on-surface-variant px-1.5 py-0.5 rounded-full font-medium flex-shrink-0">
                                  {t(`split_types.${expense.splits[0].split_type}`, { ns: "common" })}
                                </span>
                              )}
                              {expense.fund_deductions?.length > 0 && expense.fund_deductions.map((d) => (
                                <span key={d.id} className="hidden sm:inline ml-1.5 text-[10px] bg-primary-container/30 text-primary px-1.5 py-0.5 rounded-full font-medium flex-shrink-0">
                                  {d.fund_name}
                                </span>
                              ))}
                            </div>
                            <p className="text-xs text-outline sm:hidden mt-0.5 pl-[30px] truncate">
                              {expense.payer_name ?? t("expense_table.unknown_payer")}
                            </p>
                          </td>
                          <td className="px-4 py-3 text-on-surface-variant hidden sm:table-cell">{expense.payer_name ?? t("expense_table.unknown_payer")}</td>
                          <td className="px-4 py-3 text-outline hidden sm:table-cell whitespace-nowrap">{formatDateCompact(expense.date)}</td>
                          <td className="px-2 sm:px-4 py-3 text-right font-semibold text-on-surface whitespace-nowrap">
                            {expense.currency_code !== group.currency_code ? (
                              <div>
                                <span>{formatCurrency(Number(expense.amount), expense.currency_code)}</span>
                                <p className="text-xs text-outline font-normal">
                                  ≈ {formatCurrency(Number(expense.converted_amount), group.currency_code)}
                                </p>
                              </div>
                            ) : (
                              formatCurrency(Number(expense.amount), group.currency_code)
                            )}
                          </td>
                          <td className="px-1 sm:px-4 py-3">
                            <div className="flex gap-0.5 justify-end">
                              <Link
                                to={`/groups/${groupId}/expenses/${expense.id}/edit`}
                                className="hidden sm:inline-flex p-2.5 rounded-full text-outline hover:text-tertiary hover:bg-tertiary-container/20 transition-colors"
                                title={t("edit", { ns: "common" })} aria-label={t("edit", { ns: "common" })}
                              >
                                <Pencil size={15} />
                              </Link>
                              <button
                                onClick={() => handleDeleteExpense(expense.id)}
                                className="p-2.5 rounded-full text-outline hover:text-error hover:bg-error-container/20 transition-colors"
                                title={t("delete", { ns: "common" })} aria-label={t("delete", { ns: "common" })}
                              >
                                <Trash2 size={15} />
                              </button>
                            </div>
                          </td>
                        </tr>
                      ))}
                    </Fragment>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {/* Infinite scroll sentinel + count */}
          {filteredExpenses.length > 0 && (
            <div className="text-center space-y-2">
              <p className="text-xs text-outline">
                {hasMore
                  ? t("expenses.showing_loaded", { count: filteredExpenses.length, n: formatNumber(filteredExpenses.length) })
                  : t("expenses.all_loaded", { count: filteredExpenses.length, n: formatNumber(filteredExpenses.length) })}
              </p>
              {hasMore && loadMoreFailed && (
                <LoadError compact onRetry={retryLoadMore} />
              )}
              {hasMore && !loadMoreFailed && (
                <div ref={loadMoreRef} className="h-10 flex items-center justify-center">
                  <p className="text-xs text-outline animate-pulse">{t("expenses.loading_more")}</p>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* ══════════════════════════════════════════════════════════
          BALANCES TAB
         ══════════════════════════════════════════════════════════ */}
      {tab === "balances" && (
        <div className="space-y-6">
          {balances.length > 0 && (
            <div className="flex items-center justify-end gap-2">
              <label className="text-xs text-on-surface-variant">{t("balances.sort_by")}</label>
              <select
                value={balanceSort}
                onChange={(e) => setBalanceSort(e.target.value as BalanceSort)}
                className="bg-surface-container-high/50 border-0 rounded-full px-3 py-1.5 text-xs text-on-surface focus:outline-none focus:ring-2 focus:ring-primary hover:bg-surface-container transition-colors"
              >
                <option value="name_asc">{t("balances.sort_name_asc")}</option>
                <option value="name_desc">{t("balances.sort_name_desc")}</option>
                <option value="balance_desc">{t("balances.sort_balance_desc")}</option>
                <option value="balance_asc">{t("balances.sort_balance_asc")}</option>
              </select>
            </div>
          )}
          {/* Member balances */}
          <div className="space-y-3">
            {balances.length === 0 ? (
              <div className="bg-surface-container-lowest rounded-2xl shadow-editorial py-12 text-center">
                <p className="text-on-surface-variant text-sm">{t("balances.empty")}</p>
              </div>
            ) : (
              [...balances].sort((a, b) => {
                switch (balanceSort) {
                  case "name_desc": return b.member_name.localeCompare(a.member_name);
                  case "balance_desc": return Number(b.balance) - Number(a.balance);
                  case "balance_asc": return Number(a.balance) - Number(b.balance);
                  case "name_asc":
                  default: return a.member_name.localeCompare(b.member_name);
                }
              }).map((b) => {
                const bal = Number(b.balance);
                const isPositive = bal > 0;
                const isNegative = bal < 0;
                return (
                  <div
                    key={b.member_id}
                    className="bg-surface-container-lowest rounded-2xl shadow-editorial px-4 py-3.5 flex items-center justify-between"
                  >
                    <Link
                      to={`/groups/${groupId}/reports/member/${b.member_id}`}
                      className="flex items-center gap-3 min-w-0 group/member rounded-xl -m-1 p-1 hover:bg-surface-container/40 transition-colors"
                      title={t("balances.view_analytics", { name: b.member_name })} aria-label={t("balances.view_analytics", { name: b.member_name })}
                    >
                      <div className="w-10 h-10 rounded-full bg-surface-container flex items-center justify-center text-sm font-bold text-on-surface-variant flex-shrink-0">
                        {b.member_name[0]?.toUpperCase()}
                      </div>
                      <p className="font-semibold text-on-surface text-sm truncate group-hover/member:text-primary group-hover/member:underline underline-offset-2 transition-colors">
                        {b.member_name}
                      </p>
                    </Link>
                    <div className="flex items-center gap-2">
                      {getMemberPaymentMethods(b.member_id).length > 0 && (
                        <button
                          onClick={() => { setPaymentInfoMemberId(b.member_id); setPaymentInfoAmount(undefined); }}
                          className="p-2 text-outline hover:text-primary hover:bg-primary-container/20 rounded-full transition-colors"
                          title={t("payment_info")} aria-label={t("payment_info")}
                        >
                          <Landmark size={16} />
                        </button>
                      )}
                      <span
                        className={cn(
                          "font-bold text-sm whitespace-nowrap tabular-nums",
                          isPositive ? "text-primary" : isNegative ? "text-error" : "text-outline"
                        )}
                      >
                        {bal > 0 ? "+" : ""}
                        {formatCurrency(bal, group.currency_code)}
                      </span>
                    </div>
                  </div>
                );
              })
            )}
          </div>

        </div>
      )}

      {/* ══════════════════════════════════════════════════════════
          SETTLEMENTS TAB
         ══════════════════════════════════════════════════════════ */}
      {tab === "settlements" && (
        <div className="space-y-3">
          {/* Action row */}
          <div className="flex items-center justify-end gap-2">
            <button
              onClick={openGiveMoneyModal}
              className="flex items-center gap-2 bg-surface-container hover:bg-surface-container-high text-on-surface font-medium px-4 py-2 rounded-full text-sm transition-colors"
            >
              <Gift size={16} />
              <span>{t("actions.give_money")}</span>
            </button>
            <button
              onClick={() => openTransferModal("transfer")}
              className="flex items-center gap-2 bg-primary hover:bg-primary-dim text-on-primary font-medium px-4 py-2 rounded-full text-sm transition-colors"
            >
              <ArrowLeftRight size={16} />
              <span>{t("actions.transfer")}</span>
            </button>
          </div>
          {settlements.length === 0 ? (
            <div className="bg-surface-container-lowest rounded-2xl shadow-editorial py-16 text-center">
              <div className="text-5xl mb-4">✅</div>
              <p className="font-semibold text-on-surface text-base">{t("settlements.empty_title")}</p>
              <p className="text-sm text-on-surface-variant mt-1">{t("settlements.empty_subtitle")}</p>
            </div>
          ) : (
            settlements.map((s) => (
              <div
                key={s.id}
                className="bg-surface-container-lowest rounded-2xl shadow-editorial px-4 py-4 flex items-center justify-between gap-3"
              >
                <div className="flex items-center gap-3 min-w-0">
                  <div className={cn(
                    "w-10 h-10 rounded-full flex items-center justify-center flex-shrink-0",
                    s.type === "gift"
                      ? "bg-secondary-container/30 text-secondary"
                      : s.type === "transfer"
                      ? "bg-tertiary-container/20 text-tertiary"
                      : "bg-primary-container/20 text-primary"
                  )}>
                    {s.type === "gift" ? <Gift size={18} /> : s.type === "transfer" ? <ArrowLeftRight size={18} /> : <Check size={18} />}
                  </div>
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5 text-sm min-w-0">
                      <span className="font-semibold text-on-surface truncate">{s.from_member_name ?? "?"}</span>
                      <ArrowRight size={12} className="text-outline flex-shrink-0" />
                      <span className="font-semibold text-on-surface truncate">{s.to_member_name ?? "?"}</span>
                    </div>
                    {s.description && (
                      <p className="text-xs text-on-surface-variant mt-0.5 truncate">{s.description}</p>
                    )}
                    <p className="text-[11px] text-outline mt-0.5">
                      {formatDate(s.settled_at)}
                    </p>
                  </div>
                </div>
                <div className="text-right flex-shrink-0">
                  <p className="font-bold text-primary text-sm whitespace-nowrap tabular-nums">
                    {formatCurrency(Number(s.amount), group.currency_code)}
                  </p>
                  <span className={cn(
                    "text-[10px] font-medium uppercase tracking-wide",
                    s.type === "gift" ? "text-secondary" : s.type === "transfer" ? "text-tertiary" : "text-primary"
                  )}>
                    {s.type === "gift" ? t("settlements.type_gift") : s.type === "transfer" ? t("settlements.type_transfer") : t("settlements.type_settlement")}
                  </span>
                </div>
                <button
                  onClick={() => openTransferModal(
                    s.type || "settle_up",
                    s.from_member, s.to_member, Number(s.amount), s.id, s.description ?? ""
                  )}
                  className="p-2.5 rounded-full text-outline hover:text-tertiary hover:bg-tertiary-container/20 transition-colors"
                  title={t("edit", { ns: "common" })} aria-label={t("edit", { ns: "common" })}
                >
                  <Pencil size={14} />
                </button>
              </div>
            ))
          )}
        </div>
      )}

      {/* ══════════════════════════════════════════════════════════
          FUNDS TAB
         ══════════════════════════════════════════════════════════ */}
      {tab === "funds" && (
        <div className="space-y-3">
          <div className="flex items-center justify-between">
            <h3 className="text-base font-bold text-on-surface">{t("funds.title")}</h3>
            <button
              onClick={() => setShowCreateFund(true)}
              className="flex items-center gap-1.5 bg-primary hover:bg-primary-dim text-on-primary font-medium px-4 py-2 rounded-full text-sm transition-colors"
            >
              <Plus size={16} /> {t("funds.new_fund")}
            </button>
          </div>

          {funds.length === 0 ? (
            <div className="bg-surface-container-lowest rounded-2xl shadow-editorial py-16 text-center">
              <div className="text-5xl mb-4">💰</div>
              <p className="font-semibold text-on-surface text-base">{t("funds.empty_title")}</p>
              <p className="text-sm text-on-surface-variant mt-1">{t("funds.empty_subtitle")}</p>
            </div>
          ) : (
            funds.map((fund) => (
              <Link
                key={fund.id}
                to={`/groups/${groupId}/funds/${fund.id}`}
                className={cn(
                  "block bg-surface-container-lowest rounded-2xl shadow-editorial px-4 py-4 transition-shadow hover:shadow-editorial-xl",
                  !fund.is_active && "opacity-50"
                )}
              >
                <div className="flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 min-w-0">
                      <span className="font-semibold text-on-surface text-sm truncate">{fund.name}</span>
                      {!fund.is_active && (
                        <span className="text-[10px] bg-surface-container text-on-surface-variant px-2 py-0.5 rounded-full font-medium uppercase tracking-wide">
                          {t("funds.closed")}
                        </span>
                      )}
                    </div>
                    <p className="text-xs text-on-surface-variant mt-1 truncate">
                      {t("funds.holder")}: {fund.holder_name} · {t("funds.transactions_count", { count: fund.transaction_count, n: formatNumber(fund.transaction_count) })}
                    </p>
                  </div>
                  <div className="text-right flex-shrink-0">
                    <p className={cn(
                      "text-base font-bold",
                      fund.balance > 0 ? "text-primary" : "text-outline"
                    )}>
                      {formatCurrency(fund.balance, group.currency_code)}
                    </p>
                    <p className="text-[10px] text-outline uppercase tracking-wide">{t("funds.balance")}</p>
                  </div>
                </div>
              </Link>
            ))
          )}
        </div>
      )}

      {/* ── Give Money Modal ── */}
      {showGiveMoney && (
        <div
          className="fixed inset-0 bg-black/40 z-50 flex items-end sm:items-center justify-center"
          onClick={() => setShowGiveMoney(false)}
        >
          <div role="dialog" aria-modal="true"
            className="bg-surface-container-lowest rounded-t-2xl sm:rounded-2xl w-full sm:max-w-md shadow-editorial-xl max-h-[90vh] overflow-y-auto"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between px-6 pt-6 pb-2">
              <div className="flex items-center gap-2.5">
                <div className="w-9 h-9 rounded-full bg-secondary-container/30 flex items-center justify-center">
                  <Gift size={18} className="text-secondary" />
                </div>
                <div>
                  <h3 className="text-lg font-bold text-on-surface">{t("give_money_modal.title")}</h3>
                  <p className="text-xs text-outline">{t("give_money_modal.subtitle")}</p>
                </div>
              </div>
              <button aria-label={t("close", { ns: "common" })}
                onClick={() => setShowGiveMoney(false)}
                className="p-2 text-outline hover:text-on-surface hover:bg-surface-container rounded-full transition-colors"
              >
                <X size={18} />
              </button>
            </div>

            <div className="px-6 pb-6 pt-3 space-y-4">
              <div>
                <label className="block text-xs font-medium text-on-surface-variant mb-1.5">{t("give_money_modal.from")}</label>
                <MemberSearchSelect
                  value={giftFrom}
                  onChange={(id) => {
                    setGiftFrom(id);
                    setGiftRecipients((current) => current.filter((recipientId) => recipientId !== id));
                  }}
                  members={members}
                  placeholder={t("transfer_modal.search_person")}
                />
              </div>

              <div>
                <div className="flex items-center justify-between mb-1.5">
                  <label className="text-xs font-medium text-on-surface-variant">
                    {t("give_money_modal.recipients")}
                  </label>
                  <button
                    type="button"
                    onClick={() => {
                      const eligible = members.filter((member) => member.id !== giftFrom).map((member) => member.id);
                      setGiftRecipients(giftRecipients.length === eligible.length ? [] : eligible);
                    }}
                    className="text-xs font-medium text-primary"
                  >
                    {giftRecipients.length === members.filter((member) => member.id !== giftFrom).length
                      ? t("give_money_modal.clear_all")
                      : t("give_money_modal.select_all")}
                  </button>
                </div>
                <div className="max-h-48 overflow-y-auto rounded-xl bg-surface-container-high/50 p-2 space-y-1">
                  {members.filter((member) => member.id !== giftFrom).map((member) => (
                    <label
                      key={member.id}
                      className="flex items-center gap-3 px-2 py-2 rounded-lg hover:bg-surface-container cursor-pointer"
                    >
                      <input
                        type="checkbox"
                        checked={giftRecipients.includes(member.id)}
                        onChange={() => setGiftRecipients((current) =>
                          current.includes(member.id)
                            ? current.filter((id) => id !== member.id)
                            : [...current, member.id]
                        )}
                        className="accent-primary w-4 h-4"
                      />
                      <span className="text-sm text-on-surface">{member.display_name}</span>
                    </label>
                  ))}
                </div>
                <p className="text-xs text-outline mt-1.5">
                  {t("give_money_modal.selected", { count: giftRecipients.length })}
                </p>
              </div>

              <div>
                <div className="grid grid-cols-2 gap-1 bg-surface-container rounded-xl p-1 mb-3">
                  {(["per_recipient", "total"] as const).map((mode) => (
                    <button
                      key={mode}
                      type="button"
                      onClick={() => setGiftAmountMode(mode)}
                      className={cn(
                        "py-2 rounded-lg text-xs font-medium transition-colors",
                        giftAmountMode === mode
                          ? "bg-surface-container-lowest text-primary shadow-editorial"
                          : "text-on-surface-variant"
                      )}
                    >
                      {t(`give_money_modal.mode_${mode}`)}
                    </button>
                  ))}
                </div>
                <label className="block text-xs font-medium text-on-surface-variant mb-1.5">
                  {giftAmountMode === "per_recipient"
                    ? t("give_money_modal.amount_each")
                    : t("give_money_modal.total_amount")} ({group.currency_code})
                </label>
                <MoneyInput value={giftAmount} onChange={setGiftAmount} currencyCode={group.currency_code} />
              </div>

              {giftAmount && giftRecipients.length > 0 && (
                <div className="rounded-xl bg-secondary-container/20 px-4 py-3 text-sm">
                  <div className="flex justify-between text-on-surface-variant">
                    <span>{t("give_money_modal.each_person")}</span>
                    <span className="font-semibold text-on-surface">
                      {formatCurrency(
                        giftAmountMode === "per_recipient"
                          ? Number(giftAmount)
                          : Number(giftAmount) / giftRecipients.length,
                        group.currency_code
                      )}
                    </span>
                  </div>
                  <div className="flex justify-between mt-1 text-on-surface-variant">
                    <span>{t("give_money_modal.total")}</span>
                    <span className="font-bold text-secondary">
                      {formatCurrency(
                        giftAmountMode === "per_recipient"
                          ? Number(giftAmount) * giftRecipients.length
                          : Number(giftAmount),
                        group.currency_code
                      )}
                    </span>
                  </div>
                </div>
              )}

              <div>
                <label className="block text-xs font-medium text-on-surface-variant mb-1.5">
                  {t("give_money_modal.note")} <span className="text-outline font-normal">({t("give_money_modal.optional")})</span>
                </label>
                <input
                  type="text"
                  value={giftNote}
                  onChange={(e) => setGiftNote(e.target.value)}
                  placeholder={t("give_money_modal.note_placeholder")}
                  className="w-full bg-surface-container-high/50 border-0 rounded-xl px-3 py-2.5 text-sm text-on-surface focus:outline-none focus:ring-2 focus:ring-primary"
                />
              </div>

              <div className="flex gap-3 pt-2">
                <button
                  onClick={() => setShowGiveMoney(false)}
                  className="flex-1 bg-surface-container hover:bg-surface-container-high text-on-surface font-medium py-2.5 rounded-full text-sm"
                >
                  {t("give_money_modal.cancel")}
                </button>
                <button
                  onClick={handleGiveMoney}
                  disabled={givingMoney || !giftFrom || giftRecipients.length === 0 || !giftAmount || Number(giftAmount) <= 0}
                  className="flex-1 bg-primary hover:bg-primary-dim disabled:opacity-50 text-on-primary font-medium py-2.5 rounded-full text-sm"
                >
                  {givingMoney ? t("give_money_modal.saving") : t("give_money_modal.record")}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ══════════════════════════════════════════════════════════
          TRANSFER / SETTLE MODAL
         ══════════════════════════════════════════════════════════ */}
      {showTransfer && (
        <div
          className="fixed inset-0 bg-black/40 z-50 flex items-end sm:items-center justify-center"
          onClick={() => setShowTransfer(false)}
        >
          <div role="dialog" aria-modal="true"
            className="bg-surface-container-lowest rounded-t-2xl sm:rounded-2xl w-full sm:max-w-md shadow-editorial-xl max-h-[90vh] overflow-y-auto"
            onClick={(e) => e.stopPropagation()}
          >
            {/* Modal header */}
            <div className="flex items-center justify-between px-6 pt-6 pb-2">
              <div className="flex items-center gap-2.5">
                <div className="w-9 h-9 rounded-full bg-primary-container/20 flex items-center justify-center">
                  <ArrowLeftRight size={18} className="text-primary" />
                </div>
                <div>
                  <h3 className="text-lg font-bold text-on-surface">
                    {editingSettlementId
                      ? transferType === "gift"
                        ? t("transfer_modal.title_edit_gift")
                        : t("transfer_modal.title_edit")
                      : transferType === "settle_up"
                        ? t("transfer_modal.title_settle_up")
                        : t("transfer_modal.title_transfer")}
                  </h3>
                  {!editingSettlementId && (
                    <Link
                      to={`/groups/${groupId}/add-expense`}
                      className="text-xs text-outline hover:text-primary transition-colors"
                    >
                      {t("transfer_modal.expense_hint")}
                    </Link>
                  )}
                </div>
              </div>
              <button aria-label={t("close", { ns: "common" })}
                onClick={() => setShowTransfer(false)}
                className="p-2 text-outline hover:text-on-surface hover:bg-surface-container rounded-full transition-colors"
              >
                <X size={18} />
              </button>
            </div>

            {/* Modal body */}
            <div className="px-6 pb-6 pt-3 space-y-4">
              <div>
                <label className="block text-xs font-medium text-on-surface-variant mb-1.5">{t("transfer_modal.from")}</label>
                <MemberSearchSelect
                  value={transferFrom}
                  onChange={setTransferFrom}
                  members={members}
                  placeholder={t("transfer_modal.search_person")}
                  excludeId={transferTo}
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-on-surface-variant mb-1.5">{t("transfer_modal.to")}</label>
                <MemberSearchSelect
                  value={transferTo}
                  onChange={setTransferTo}
                  members={members}
                  placeholder={t("transfer_modal.search_person")}
                  excludeId={transferFrom}
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-on-surface-variant mb-1.5">
                  {t("transfer_modal.amount")} ({group.currency_code})
                </label>
                <MoneyInput
                  value={transferAmount}
                  onChange={setTransferAmount}
                  currencyCode={group.currency_code}
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-on-surface-variant mb-1.5">
                  {t("transfer_modal.note")} <span className="text-outline font-normal">({t("transfer_modal.note_optional")})</span>
                </label>
                <input
                  type="text"
                  value={transferNote}
                  onChange={(e) => setTransferNote(e.target.value)}
                  placeholder={t("transfer_modal.note_placeholder")}
                  className="w-full bg-surface-container-high/50 border-0 rounded-xl px-3 py-2.5 text-sm text-on-surface focus:outline-none focus:ring-2 focus:ring-primary hover:bg-surface-container transition-colors"
                />
              </div>

              {/* Payment info + QR */}
              {transferTo && getMemberPaymentMethods(transferTo).length > 0 && (
                <div className="pt-3 border-t border-outline-variant/10">
                  <p className="text-xs font-medium text-on-surface-variant mb-2">
                    {t("transfer_modal.payment_info_for", { name: members.find((m) => m.id === transferTo)?.display_name })}
                  </p>
                  <PaymentMethodCards
                    methods={getMemberPaymentMethods(transferTo).map((pm) => pm.payment_method)}
                    amount={transferAmount ? parseFloat(transferAmount) : undefined}
                    qrMessage={transferNote || `Chia: ${group.name}`}
                  />
                </div>
              )}

              {/* Actions */}
              <div className="flex gap-3 pt-2">
                <button
                  onClick={() => setShowTransfer(false)}
                  className="flex-1 bg-surface-container hover:bg-surface-container-high text-on-surface font-medium py-2.5 rounded-full text-sm transition-colors"
                >
                  {t("transfer_modal.cancel")}
                </button>
                <button
                  onClick={handleTransfer}
                  disabled={transferring || !transferFrom || !transferTo || !transferAmount}
                  className="flex-1 bg-primary hover:bg-primary-dim disabled:opacity-50 text-on-primary font-medium py-2.5 rounded-full text-sm transition-colors"
                >
                  {transferring ? t("transfer_modal.saving") : editingSettlementId ? t("transfer_modal.save_changes") : transferType === "settle_up" ? t("transfer_modal.settle_up") : t("transfer_modal.record_transfer")}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ── Create Fund Modal ── */}
      {showCreateFund && (
        <div
          className="fixed inset-0 bg-black/40 z-50 flex items-end sm:items-center justify-center"
          onClick={() => setShowCreateFund(false)}
        >
          <div role="dialog" aria-modal="true"
            className="bg-surface-container-lowest rounded-t-2xl sm:rounded-2xl w-full sm:max-w-md shadow-editorial-xl max-h-[90vh] overflow-y-auto"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between px-6 pt-6 pb-2">
              <h3 className="text-lg font-bold text-on-surface">{t("fund_modal.title")}</h3>
              <button aria-label={t("close", { ns: "common" })}
                onClick={() => setShowCreateFund(false)}
                className="p-2 text-outline hover:text-on-surface hover:bg-surface-container rounded-full transition-colors"
              >
                <X size={18} />
              </button>
            </div>
            <div className="px-6 pb-6 pt-3 space-y-4">
              <div>
                <label className="block text-xs font-medium text-on-surface-variant mb-1.5">{t("fund_modal.name_label")} *</label>
                <input
                  type="text"
                  value={newFundName}
                  onChange={(e) => setNewFundName(e.target.value)}
                  placeholder={t("fund_modal.name_placeholder")}
                  className="w-full bg-surface-container-high/50 border-0 rounded-xl px-3 py-2.5 text-sm text-on-surface focus:outline-none focus:ring-2 focus:ring-primary hover:bg-surface-container transition-colors"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-on-surface-variant mb-1.5">
                  {t("fund_modal.description_label")} <span className="text-outline font-normal">({t("fund_modal.description_optional")})</span>
                </label>
                <input
                  type="text"
                  value={newFundDescription}
                  onChange={(e) => setNewFundDescription(e.target.value)}
                  placeholder={t("fund_modal.description_placeholder")}
                  className="w-full bg-surface-container-high/50 border-0 rounded-xl px-3 py-2.5 text-sm text-on-surface focus:outline-none focus:ring-2 focus:ring-primary hover:bg-surface-container transition-colors"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-on-surface-variant mb-1.5">{t("fund_modal.holder_label")}</label>
                <select
                  value={newFundHolder}
                  onChange={(e) => setNewFundHolder(e.target.value)}
                  className="w-full bg-surface-container-high/50 border-0 rounded-xl px-3 py-2.5 text-sm text-on-surface focus:outline-none focus:ring-2 focus:ring-primary hover:bg-surface-container transition-colors appearance-none cursor-pointer"
                >
                  <option value="">{t("fund_modal.holder_default")}</option>
                  {members.filter((m) => m.is_active).map((m) => (
                    <option key={m.id} value={m.id}>{m.display_name}</option>
                  ))}
                </select>
              </div>
              <div className="flex gap-3 pt-2">
                <button
                  onClick={() => setShowCreateFund(false)}
                  className="flex-1 bg-surface-container hover:bg-surface-container-high text-on-surface font-medium py-2.5 rounded-full text-sm transition-colors"
                >
                  {t("fund_modal.cancel")}
                </button>
                <button
                  onClick={async () => {
                    if (!newFundName.trim() || !groupId || creatingFund) return;
                    setCreatingFund(true);
                    try {
                      await createFund(groupId, {
                        name: newFundName.trim(),
                        description: newFundDescription.trim() || null,
                        holder_id: newFundHolder || null,
                      });
                      setShowCreateFund(false);
                      setNewFundName("");
                      setNewFundDescription("");
                      setNewFundHolder("");
                      await loadAll();
                    } catch {
                      toast.error(t("fund_modal.failed_create"));
                    } finally {
                      setCreatingFund(false);
                    }
                  }}
                  disabled={!newFundName.trim() || creatingFund}
                  className="flex-1 bg-primary hover:bg-primary-dim disabled:opacity-50 text-on-primary font-medium py-2.5 rounded-full text-sm transition-colors"
                >
                  {t("fund_modal.create")}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ── Add Member Modal ── */}
      {showAddMember && (
        <div
          className="fixed inset-0 bg-black/40 z-50 flex items-end sm:items-center justify-center"
          onClick={() => setShowAddMember(false)}
        >
          <div role="dialog" aria-modal="true"
            className="bg-surface-container-lowest rounded-t-2xl sm:rounded-2xl w-full sm:max-w-md shadow-editorial-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between px-6 pt-6 pb-2">
              <div className="flex items-center gap-2.5">
                <div className="w-9 h-9 rounded-full bg-primary-container/20 flex items-center justify-center">
                  <UserPlus size={18} className="text-primary" />
                </div>
                <h3 className="text-lg font-bold text-on-surface">{t("add_member_modal.title")}</h3>
              </div>
              <button aria-label={t("close", { ns: "common" })}
                onClick={() => setShowAddMember(false)}
                className="p-2 text-outline hover:text-on-surface hover:bg-surface-container rounded-full transition-colors"
              >
                <X size={18} />
              </button>
            </div>
            <div className="px-6 pb-6 pt-3 space-y-4">
              <div>
                <label className="block text-xs font-medium text-on-surface-variant mb-1.5">{t("add_member_modal.name_label")} *</label>
                <input
                  type="text"
                  value={newMemberName}
                  onChange={(e) => setNewMemberName(e.target.value)}
                  placeholder={t("add_member_modal.name_placeholder")}
                  className="w-full bg-surface-container-high/50 border-0 rounded-xl px-3 py-2.5 text-sm text-on-surface focus:outline-none focus:ring-2 focus:ring-primary hover:bg-surface-container transition-colors"
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      if (newMemberName.trim() && groupId) {
                        setAddingMember(true);
                        addMember(groupId, { display_name: newMemberName.trim() })
                          .then(() => { setShowAddMember(false); setNewMemberName(""); loadAll(); })
                          .catch(() => toast.error(t("add_member_modal.failed_add")))
                          .finally(() => setAddingMember(false));
                      }
                    }
                  }}
                />
              </div>
              <p className="text-xs text-on-surface-variant">
                {t("add_member_modal.invite_hint")}
              </p>
              <button
                onClick={copyInviteCode}
                className="w-full flex items-center justify-center gap-2 bg-surface-container hover:bg-surface-container-high text-on-surface font-medium px-4 py-2.5 rounded-full text-sm transition-colors"
              >
                {copied ? <Check size={16} className="text-primary" /> : <Share2 size={16} />}
                {copied ? t("link_copied") : t("copy_invite")}
              </button>
              <div className="flex gap-3 pt-2">
                <button
                  onClick={() => setShowAddMember(false)}
                  className="flex-1 bg-surface-container hover:bg-surface-container-high text-on-surface font-medium py-2.5 rounded-full text-sm transition-colors"
                >
                  {t("add_member_modal.cancel")}
                </button>
                <button
                  onClick={async () => {
                    if (!newMemberName.trim() || !groupId) return;
                    setAddingMember(true);
                    try {
                      await addMember(groupId, { display_name: newMemberName.trim() });
                      setShowAddMember(false);
                      setNewMemberName("");
                      await loadAll();
                    } catch {
                      toast.error(t("add_member_modal.failed_add"));
                    } finally {
                      setAddingMember(false);
                    }
                  }}
                  disabled={!newMemberName.trim() || addingMember}
                  className="flex-1 bg-primary hover:bg-primary-dim disabled:opacity-50 text-on-primary font-medium py-2.5 rounded-full text-sm transition-colors"
                >
                  {addingMember ? t("add_member_modal.adding") : t("add_member_modal.add")}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ── Payment Info Modal ── */}
      <PaymentInfoModal
        memberName={members.find((m) => m.id === paymentInfoMemberId)?.display_name ?? ""}
        methods={paymentInfoMemberId ? getMemberPaymentMethods(paymentInfoMemberId) : []}
        isOpen={!!paymentInfoMemberId}
        onClose={() => { setPaymentInfoMemberId(null); setPaymentInfoAmount(undefined); }}
        amount={paymentInfoAmount}
        qrMessage={`Chia: ${group.name}`}
      />
    </div>
  );
}
