/**
 * iPhone KDP helper orchestrator (Royaltix-aligned).
 *
 * Capture once → Keychain session → native replay.
 * Recent wakes (BG / push / interval): today + yesterday, then a leftover slice
 * of nightly/gap/deferred days (14). Processing wakes finish 30→90 onboarding
 * and drain up to 30 leftover days. Nightly last-30 is not sealed until every
 * day in the window is imported; missed days are recovered from the journal and
 * from cloud coverage holes.
 */
import { AppState } from "react-native";
import { getNativeWakeDeadline } from "inteliads-native-sync";
import { resolveKdpDeliveryDeadline } from "./deliveryDeadline.ts";
import { SHORT_PRICING_MAX_BOOKS } from "./pricingCheckpoint.ts";
import { canStartReportDay, taskRequestTimeout, KdpTaskBudgetExpired, withKdpTaskRequest, withKdpPreparationBudget } from "./backgroundBudget.ts";
import { supabase } from "../supabase.ts";
import { resolveHelperAccountId } from "./accounts.ts";
import { orderDaysForWake, reopenOnboardingIfIncomplete } from "./coverage.ts";
import { addDaysYmd, eachYmd, ymdInTz } from "./dates.ts";
import {
  acknowledgeDeferredDays,
  deferredDayLimitForWake,
  journalDeferredDays,
} from "./deferred.ts";
import { cloudHistorySealsOnboarding, cloudMissingDays } from "./history.ts";
import {
  loadHelperAccountId,
  loadHelperDeferredDays,
  loadHelperSyncState,
  loadHelperTemplates,
  saveHelperAccountId,
  saveHelperDeferredDays,
  saveHelperLastDayReceipt,
  saveHelperReplayCurrency,
  saveHelperSyncState,
  saveHelperTemplates,
} from "./persist.ts";
import { appendKdpActivity } from "./activity.ts";
import { parseKdpJsonOrThrow, rebuildTemplateForDay } from "./replay.ts";
import {
  hasIncompleteNightly,
  ONBOARDING_DAYS,
  planSync,
  resolveWakeMode,
  sealNightlyIfClear,
  type KdpSyncState,
  type KdpWakeMode,
} from "./planner.ts";
import {
  getKdpHelperStatus,
  hydrateKdpTemplates,
  kdpPageFetch,
  kdpTemplatesReady,
  navigateKdpWebView,
  setKdpHelperError,
  setKdpHelperRunning,
} from "./runtime.ts";
import { isKdpHelperScreenFocused } from "./helperUi.ts";
import { getKdpRoyaltySource } from "./sourceStore.ts";
import { isIosHelperEnabled, type KdpRoyaltySource } from "./source.ts";
import { loadKdpWebSession } from "./session.ts";
import { KDP_CAPTURE_PAGES } from "./templates.ts";
import { writeKdpCatalog, writeKdpDay } from "./upsert.ts";
import {
  allKdpMarketplaceTargets,
  type KdpMarketplaceTarget,
} from "./marketplace.ts";
import { evaluateRoyaltyOverwriteSafety } from "./royaltyOverwriteSafety.ts";
import { createSingleFlight } from "./singleFlight.ts";
import { mapKdpMarketplacesSettled } from "./vendor/kdp-report-scheduler.js";
import { runShelfHeal } from "./runShelfHeal.ts";
import { syncKdpPaperbackPricing } from "./pricingSync.ts";
import { hydratePricingAuthBannerFromBootstrap } from "./pricingBootstrap.ts";
import { assertCompleteKdpReport, isExplicitEmptyKdpActivity, type KdpCompleteCapture } from "./vendor/kdp-complete-capture.js";
import {
  buildKdpFromJsons, buildTitlesRows, extractBooksObj, findKdpReportRoot,
  normalizeHistogramTitleToYmd, type KdpReportFact,
} from "./vendor/kdpVendor.generated.js";

const CAPTURE_WAIT_MS = 28_000;
const LOGIN_WAIT_MS = 8_000;
const WEBVIEW_ATTACH_WAIT_MS = 12_000;
const RATE_LIMIT_BACKOFF_MS = 2_500;

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function publishKdpSyncSnapshot(args: {
  status: string;
  detail: string;
  isActive: boolean;
  progress?: number;
  completedAtMs?: number;
}) {
  try {
    const { updateNativeSyncSnapshot } = await import("inteliads-native-sync");
    await updateNativeSyncSnapshot({
      status: args.status,
      detail: args.detail,
      isActive: args.isActive,
      progress: args.progress,
      completedAtMs: args.completedAtMs,
      accountName: "InteliAds",
      reload: true,
    });
  } catch {
    /* native module optional on sim / pre-link */
  }
}

async function waitUntil(pred: () => boolean, ms: number, step = 400): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (pred()) return true;
    await sleep(step);
  }
  return pred();
}

async function currentUserId(): Promise<string | null> {
  try {
    const { data } = await supabase.auth.getSession();
    if (data.session?.user?.id) return data.session.user.id;
  } catch {
    /* fall through */
  }
  // Email/password Nest login keeps the JWT in Keychain while the Supabase
  // AsyncStorage session can be empty — helper must still resolve the same user.
  try {
    const { resolveHelperUserId } = await import("../rulesApi");
    const fromNest = await resolveHelperUserId();
    if (fromNest) return fromNest;
  } catch {
    /* fall through */
  }
  try {
    const { loadLastMobileHomeScope } = await import("../mobileHomeSnapshot");
    const scope = await loadLastMobileHomeScope();
    if (scope?.userId) return scope.userId;
  } catch {
    /* fall through */
  }
  return null;
}

function isRateLimited(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error || "");
  return /\b429\b|too many requests|rate.?limit/i.test(message);
}

async function ensureTemplates(deadlineAtMs?: number): Promise<void> {
  const persisted = await loadHelperTemplates();
  hydrateKdpTemplates(persisted);
  if (kdpTemplatesReady()) return;

  // Background wake: templates + Keychain session are enough (no WebView).
  const session = await loadKdpWebSession();
  if (session?.cookies?.trim() && Object.keys(persisted).length > 0) {
    hydrateKdpTemplates(persisted);
    if (kdpTemplatesReady()) return;
  }

  // A locked-screen delivery cannot bootstrap an interactive Reports page.
  // Preserve work for the next foreground bootstrap rather than spend its
  // entire native allowance waiting for a WebView that cannot be attached.
  if (deadlineAtMs != null) throw new Error("KDP captured report templates unavailable; foreground bootstrap required");

  await waitUntil(() => getKdpHelperStatus().ready, WEBVIEW_ATTACH_WAIT_MS);
  const st = getKdpHelperStatus();
  if (!st.ready) throw new Error("KDP helper is still starting");
  if (!st.loggedIn) {
    throw new Error("Sign in to KDP on this iPhone first");
  }

  for (const page of KDP_CAPTURE_PAGES) {
    const available = () => {
      const template = getKdpHelperStatus().templates[page.type];
      return !!template && (page.type !== "orders" || !/\/orders\/placed\//i.test(template.url));
    };
    if (available()) continue;
    setKdpHelperRunning(true, `Capturing ${page.type}…`);
    navigateKdpWebView(page.url);
    await waitUntil(available, CAPTURE_WAIT_MS);
  }
  await saveHelperTemplates(getKdpHelperStatus().templates);
  if (!kdpTemplatesReady()) {
    throw new Error("Could not capture KDP reports. Open royalties, orders, and KENP once while signed in.");
  }
}

async function fetchJsonForType(
  type: "royalties" | "orders" | "kenp" | "titles" | "titles_latest" | "royalties_titles",
  ymd: string,
  preferredCurrency: string | null = null,
  marketplace: KdpMarketplaceTarget | null = null,
  deadlineAtMs?: number,
) {
  const templates = getKdpHelperStatus().templates;
  // Captured title rows carry ASIN activity; marketplace overview rows do not.
  const template = type === "orders"
    ? (templates.orders_titles && !/\/orders\/placed\//i.test(templates.orders_titles.url)
      ? templates.orders_titles : templates.orders)
    : type === "kenp"
      ? templates.kenp_titles || templates.kenp
      : templates[type];
  if (!template) return null;
  if (type === "orders" && /\/orders\/placed\//i.test(template.url)) {
    throw new Error("Processed KDP orders need a fresh capture; existing activity preserved");
  }
  const req = rebuildTemplateForDay(template, type, ymd, { preferredCurrency, marketplace });
  const attempt = async () => {
    const result = await kdpPageFetch({ ...req, timeoutMs: taskRequestTimeout(deadlineAtMs) });
    if (Number(result.status) === 405) {
      const alt = req.method.toUpperCase() === "GET" ? "POST" : "GET";
      const retry = await kdpPageFetch({
        ...req,
        timeoutMs: taskRequestTimeout(deadlineAtMs),
        method: alt,
        body: alt === "GET" ? null : req.body,
      });
      return parseKdpJsonOrThrow(retry, type);
    }
    if (Number(result.status) === 429) {
      throw new Error(`${type} fetch failed (429)`);
    }
    return parseKdpJsonOrThrow(result, type);
  };
  try {
    return await attempt();
  } catch (error) {
    if (!isRateLimited(error)) throw error;
    if (deadlineAtMs != null && deadlineAtMs - Date.now() <= RATE_LIMIT_BACKOFF_MS + 5_000) throw new KdpTaskBudgetExpired();
    await sleep(RATE_LIMIT_BACKOFF_MS);
    try {
      return await attempt();
    } catch (retryError) {
      throw retryError;
    }
  }
}

async function fetchDayPayloads(
  ymd: string,
  currency: "EUR" | "USD" | string,
  marketplace: KdpMarketplaceTarget | null,
  deadlineAtMs?: number,
) {
  const results = await Promise.allSettled([
    fetchJsonForType("royalties", ymd, currency, marketplace, deadlineAtMs),
    fetchJsonForType("orders", ymd, currency, marketplace, deadlineAtMs),
    fetchJsonForType("kenp", ymd, currency, marketplace, deadlineAtMs),
  ]);
  // Wait for all siblings before a failed day is retried by another wake.
  const failedIndex = results.findIndex((result) => result.status === "rejected");
  const failed = results[failedIndex];
  if (failed?.status === "rejected") {
    // Transport errors otherwise lose the report/market identity in telemetry.
    // Preserve budget/auth/parser errors and never log raw requests or payloads.
    if (failed.reason instanceof Error && !(failed.reason instanceof KdpTaskBudgetExpired)
      && /^(Network request failed|fetch failed)$/i.test(failed.reason.message)) {
      const family = ["royalties", "orders", "kenp"][failedIndex];
      throw new Error(`Network request failed [KDP ${ymd} ${marketplace?.key || "ALL"} ${family}]; existing data preserved`);
    }
    throw failed.reason;
  }
  const [royaltiesJson, ordersJson, kenpJson] = results.map((result) =>
    result.status === "fulfilled" ? result.value : null);
  if (!royaltiesJson || !ordersJson || !kenpJson) {
    const scope = marketplace?.key || "ALL";
    throw new Error(`Incomplete KDP ${scope} response for ${ymd}; existing data was preserved`);
  }
  const scope = marketplace?.key || "ALL";
  const royaltiesRoot = findKdpReportRoot(royaltiesJson);
  const kenpRoot = findKdpReportRoot(kenpJson);
  const ordersRoot = findKdpReportRoot(ordersJson);
  const validateReport = (root: unknown, report: "royalties" | "orders" | "kenp") => {
    try {
      return assertCompleteKdpReport(root, ymd, normalizeHistogramTitleToYmd, report, scope);
    } catch (error) {
      const failure = error as { code?: string; message?: string; captureShape?: {
        nestedBuckets?: number | null; matchingDayBuckets?: number | null; aggregateRows?: number | null;
      } } | null;
      if (failure?.code === "KDP_CAPTURE_INCOMPLETE" && typeof failure.message === "string") {
        failure.message += ` [${ymd} ${scope} ${report}]`;
        if (failure.captureShape) failure.message += ` buckets=${failure.captureShape.nestedBuckets ?? "none"} matches=${failure.captureShape.matchingDayBuckets ?? "none"} aggregateRows=${failure.captureShape.aggregateRows ?? "none"}`;
      }
      throw error;
    }
  };
  const captureReportsComplete = validateReport(royaltiesRoot, "royalties")
    && validateReport(ordersRoot, "orders")
    && validateReport(kenpRoot, "kenp");
  const royaltyBuckets = royaltiesRoot?.nestedHistogram?.histogramList;
  const royaltyRows = Array.isArray(royaltyBuckets)
    ? royaltyBuckets.find(row => normalizeHistogramTitleToYmd(row?.title ?? row?.label ?? row?.name ?? row?.key) === ymd)?.data
    : royaltiesRoot?.histogram?.data;
  return {
    royaltiesJson, ordersJson, kenpJson, captureReportsComplete,
    emptyOrders: isExplicitEmptyKdpActivity(ordersRoot, "orders", scope),
    emptyKenp: isExplicitEmptyKdpActivity(kenpRoot, "kenp", scope),
    emptyRoyalties: Array.isArray(royaltyRows) && royaltyRows.length === 0,
  };
}

function incompleteCapture(message: string): never {
  throw Object.assign(new Error(message), { status: 503, code: "KDP_CAPTURE_INCOMPLETE" });
}

async function syncOneDay(
  accountId: string,
  ymd: string,
  titlesJson: unknown,
  marketplaceTargets: KdpMarketplaceTarget[],
  deadlineAtMs?: number,
): Promise<void> {
  // The authoritative All rollup is always USD. Native storefront requests
  // below populate kdp_daily_facts without changing the account/day total.
  const { royaltiesJson, ordersJson, kenpJson, captureReportsComplete, emptyKenp, emptyOrders } =
    await fetchDayPayloads(ymd, "USD", null, deadlineAtMs);
  const built = buildKdpFromJsons({
    ymd,
    titlesJson,
    royaltiesJson,
    ordersJson,
    kenpJson,
    adsJson: null,
    adsEntityId: null,
  });
  if (built.rowEntry.income_currency !== "USD") {
    incompleteCapture("KDP account report did not confirm USD; existing data preserved");
  }

  const { data: previous, error: previousError } = await withKdpTaskRequest(deadlineAtMs, async signal => {
    const query = supabase.from("kdp_daily_data").select("royalties,orders,kenp")
      .eq("account_id", accountId).eq("date", ymd);
    return await (signal ? query.abortSignal(signal) : query).maybeSingle();
  });
  if (previousError) {
    throw new Error(`Could not load accepted KDP baseline for ${ymd}; refusing overwrite`);
  }
  const overwriteSafety = evaluateRoyaltyOverwriteSafety({ previous, incoming: built.rowDaily });

  const isEstimated = ymd >= new Date().toISOString().slice(0, 10);
  const factRows: Array<Record<string, unknown>> = [];
  const appendFacts = (
    rows: KdpReportFact[],
    marketplace: string,
    currency: string,
  ) => {
    for (const fact of rows) {
      const asin = String(fact.asin || "").trim().toUpperCase();
      const format = String(fact.format || "").trim().toLowerCase();
      if (!/^[A-Z0-9]{10}$/.test(asin) || !["ebook", "paperback", "hardcover", "audiobook", "ku"].includes(format)
        || !Number.isSafeInteger(fact.units) || !Number.isFinite(fact.royalties)
        || !Number.isSafeInteger(fact.kenp) || fact.kenp < 0
        || (format === "ku" ? fact.units !== 0 : fact.kenp !== 0)) {
        incompleteCapture("KDP fact identity or metrics invalid; existing data preserved");
      }
      factRows.push({
        asin,
        format,
        marketplace,
        currency,
        units: fact.units,
        royalties: fact.royalties,
        kenp: fact.kenp,
        is_estimated: isEstimated,
      });
    }
  };

  let native: KdpCompleteCapture["results"] = [];
  if (marketplaceTargets.length) {
    // Keep three stores active without a fixed-batch barrier. On failure stop
    // new work and drain active requests before deferring the whole day.
    const started = Date.now();
    const captured = await mapKdpMarketplacesSettled(marketplaceTargets,
      async (target) => {
        const { captureReportsComplete, emptyKenp, emptyRoyalties, emptyOrders, ...payloads } =
          await fetchDayPayloads(ymd, target.currency, target, deadlineAtMs);
        const { rowDaily, rowEntry, facts } = buildKdpFromJsons({
          ymd,
          titlesJson,
          ...payloads,
          adsJson: null,
          adsEntityId: null,
        });
        const currency = rowEntry.income_currency;
        if (currency !== target.currency && !(currency == null && emptyRoyalties)) {
          incompleteCapture("KDP marketplace report did not confirm native currency; existing data preserved");
        }
        return { rowDaily, rowEntry, facts, captureReportsComplete, scopedEmptyKenp: emptyKenp, scopedEmptyOrders: emptyOrders };
      }, { concurrency: 3, pauseMs: 0, stopOnFailure: true });
    await appendKdpActivity(`Marketplace capture ${ymd} · ${marketplaceTargets.length} stores`, "info", {
      stage: "marketplaces", ymd, concurrency: 3, durationMs: Date.now() - started,
      stores: captured.map((result, index) => ({
        marketplace: marketplaceTargets[index].key, currency: marketplaceTargets[index].currency,
        durationMs: result.durationMs, ok: result.status === "fulfilled", skipped: result.skipped === true,
      })),
    });
    const failed = captured.find((result) => result.status === "rejected");
    if (failed?.status === "rejected") throw failed.reason;
    native = captured;
    for (const [index, result] of native.entries()) {
      const target = marketplaceTargets[index];
      if (result.status === "fulfilled") appendFacts(result.value.facts, target.key, target.currency);
    }
  } else {
    appendFacts(built.facts, "ALL", "USD");
  }

  const expectedTargets = allKdpMarketplaceTargets();
  const completeNativeCapture = marketplaceTargets.length === expectedTargets.length
    && new Set(marketplaceTargets.map(target => target.key)).size === expectedTargets.length
    && expectedTargets.every(expected => marketplaceTargets.some(target =>
      target.key === expected.key && target.currency === expected.currency && target.filterToken === expected.filterToken));
  if (!overwriteSafety.safe && !completeNativeCapture) {
    // A limited-scope capture can be reviewed, but cannot replace accepted data.
    try {
      await writeKdpDay({ accountId, built, factRows, reviewOnly: true, deadlineAtMs });
      void appendKdpActivity(`Protected ${ymd}: correction saved for administrator verification`, "error");
    } catch {
      void appendKdpActivity(`Protected ${ymd}: correction pending; review upload will retry`, "error");
    }
    throw new Error(`Protected ${ymd}: existing verified royalties and activity preserved`);
  }
  if (!completeNativeCapture) {
    incompleteCapture("KDP capture requires all native marketplaces; existing data preserved");
  }

  taskRequestTimeout(deadlineAtMs, Date.now(), 0);
  const receipt = await writeKdpDay({
    accountId,
    deadlineAtMs,
    built,
    factRows,
    completeCapture: {
      stores: marketplaceTargets, results: native,
      unscopedComplete: captureReportsComplete, unscopedEmptyKenp: emptyKenp,
      unscopedEmptyOrders: emptyOrders,
    },
  });
  if (receipt) await saveHelperLastDayReceipt(accountId, receipt).catch(() => undefined);
}

async function resolveAccountId(userId: string, profileIds: string[], deadlineAtMs?: number): Promise<string> {
  const cached = await loadHelperAccountId();
  if (cached) {
    const { data: owned } = await withKdpTaskRequest(deadlineAtMs, async signal => {
      const query = supabase.from("kdp_accounts").select("id").eq("id", cached).eq("user_id", userId);
      return await (signal ? query.abortSignal(signal) : query).maybeSingle();
    });
    if (owned?.id) return cached;
  }
  if (deadlineAtMs != null) throw new Error("KDP import account unavailable; foreground setup required");
  const resolved = await resolveHelperAccountId({ userId, profileIds });
  await saveHelperAccountId(resolved.accountId);
  if (resolved.name) {
    setKdpHelperRunning(true, `Using KDP account “${resolved.name}”`);
  }
  return resolved.accountId;
}

// AppState, silent push, native wake and the manual button can arrive together.
// They must share one report/pricing pass and one planner journal update.
export const runKdpIosHelperTick = createSingleFlight(runKdpIosHelperTickOnce);

async function runKdpIosHelperTickOnce(
  reason: string,
  opts: { force?: boolean; profileIds?: string[]; wakeMode?: KdpWakeMode; deadlineAtMs?: number } = {},
): Promise<{ ok: boolean; skipped?: boolean; reason: string; days?: number; wakeMode?: KdpWakeMode }> {
  const tickStartedAtMs = Date.now();
  // Background / resume ticks must not navigate the sign-in WebView.
  // Once signed in, Keychain replay can continue 90-day leftover in-place.
  if (isKdpHelperScreenFocused() && reason !== "manual" && !getKdpHelperStatus().loggedIn) {
    return { ok: true, skipped: true, reason: "helper_ui_focused" };
  }

  let wakeMode = opts.wakeMode ?? resolveWakeMode(reason, { force: opts.force });
  const deliveredWakeMode = wakeMode;
  let deadlineAtMs: number | undefined;
  let userId: string | null;
  try {
    deadlineAtMs = await resolveKdpDeliveryDeadline({
      mode: wakeMode, enteredAtMs: tickStartedAtMs, appState: AppState.currentState,
      readAppState: () => AppState.currentState,
      requestedDeadlineAtMs: opts.deadlineAtMs, readNativeDeadline: getNativeWakeDeadline,
    });
    if (!isIosHelperEnabled(await withKdpPreparationBudget(deadlineAtMs, getKdpRoyaltySource))) {
      return { ok: true, skipped: true, reason: "source_off" };
    }
    userId = await withKdpPreparationBudget(deadlineAtMs, currentUserId);
    if (!userId) {
      // Keep background activity truthful: a signed-out helper did not sync,
      // and the next wake can retry after the user restores the session.
      void appendKdpActivity("15 min sync skipped · sign in required", "info");
      return { ok: false, skipped: true, reason: "signed_out" };
    }
    let live = await withKdpPreparationBudget(deadlineAtMs, () => supabase.auth.getSession());
    // Background may reuse a saved session; account setup/authentication stays
    // in the foreground. SDK auth completion cannot launch detached KDP writes.
    if (!live.data.session && deadlineAtMs == null) {
      await supabase.auth.refreshSession().catch(() => null);
      live = await supabase.auth.getSession();
    }
    if (!live.data.session) {
      void appendKdpActivity("InteliAds session unavailable for KDP writes; open the app to restore it", "error");
      return { ok: false, skipped: true, reason: "supabase_session_missing" };
    }
  } catch (error) {
    if (error instanceof KdpTaskBudgetExpired) return { ok: true, skipped: true, reason: "budget_deferred", wakeMode };
    return { ok: false, skipped: true, reason: "supabase_session_missing" };
  }

  try {
    setKdpHelperRunning(true, reason === "enable" ? "Starting iPhone helper…" : "Syncing KDP…");
    setKdpHelperError(null);
    void publishKdpSyncSnapshot({
      status: "Syncing",
      detail: `KDP helper · ${reason}`,
      isActive: true,
      progress: 0.12,
    });
    void appendKdpActivity(
      reason === "enable" ? "Starting iPhone helper…" : `KDP helper tick (${reason})`,
      "info",
    );

    taskRequestTimeout(deadlineAtMs);
    const session = await loadKdpWebSession();
    const canBackgroundReplay = Boolean(session?.cookies?.trim());
    if (!canBackgroundReplay) {
      if (deadlineAtMs != null) throw new Error("KDP saved Amazon session unavailable; foreground authentication required");
      await waitUntil(() => getKdpHelperStatus().ready, LOGIN_WAIT_MS);
    }
    await ensureTemplates(deadlineAtMs);

    const accountId = await resolveAccountId(userId, opts.profileIds ?? [], deadlineAtMs);
    // Restore a prior print-pricing step-up independently from Reports auth.
    // This keeps the price gate visible after process death without labelling
    // the valid royalties session as signed out.
    void hydratePricingAuthBannerFromBootstrap(accountId);

    // A KDP account can earn royalties where it has no Ads profile. Always
    // fetch every Reports storefront before replacing its native day facts.
    const preferredCurrency = "USD" as const;
    const marketplaceTargets = allKdpMarketplaceTargets();
    await saveHelperReplayCurrency(preferredCurrency);
    setKdpHelperRunning(true, `KDP replay currency ${preferredCurrency}`);
    void appendKdpActivity(
      `Replay currency USD · ${marketplaceTargets.length || 1} marketplace scope(s)`,
      "currency",
    );

    const titlesYmd = new Date().toISOString().slice(0, 10);
    const titlesJson =
      (await fetchJsonForType("titles", titlesYmd, preferredCurrency, null, deadlineAtMs).catch(() => null)) ||
      (await fetchJsonForType("titles_latest", titlesYmd, preferredCurrency, null, deadlineAtMs).catch(() => null)) ||
      (await fetchJsonForType("royalties_titles", titlesYmd, preferredCurrency, null, deadlineAtMs).catch(() => null));
    let pricingBooksObj: Record<string, unknown> | null = null;
    let pricingFormatRows: Record<string, unknown>[] = [];
    if (titlesJson) {
      pricingBooksObj = extractBooksObj(titlesJson) as Record<string, unknown>;
      const shelf = buildTitlesRows({ accountId, booksObj: pricingBooksObj });
      pricingFormatRows = shelf.formatRows as Record<string, unknown>[];
      await writeKdpCatalog({
        accountId,
        deadlineAtMs,
        bookRows: shelf.bookRows,
        formatRows: shelf.formatRows,
        titleRows: shelf.titleRows,
      });
      if (deadlineAtMs == null) await runShelfHeal({
        userId,
        liveHelperAccountId: accountId,
        liveHelperCatalogAsins: shelf.formatRows.map((row) => String(row.asin || "")),
        pauseFullyQuarantinedJoins: false,
      });
    }

    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    let state: KdpSyncState = await loadHelperSyncState();
    let deferred = await loadHelperDeferredDays();
    const today = ymdInTz(new Date(), tz);
    const yesterday = addDaysYmd(today, -1);

    // Always reconcile last-90 coverage. A phone that sealed onboarding after
    // 45 Chrome days must reopen and finish the leftover.
    const history = await cloudHistorySealsOnboarding(accountId, today, deadlineAtMs);
    const wasOnboarded = state.onboardingDone;
    state = reopenOnboardingIfIncomplete(state, history);
    if (history.sealed && !wasOnboarded) {
      const histMsg = `Web history complete (${history.dayCount} days) — skipping 30→90 backfill`;
      setKdpHelperRunning(true, histMsg);
      void appendKdpActivity(histMsg, "onboarding");
    } else if (history.missingHistorical.length) {
      deferred = journalDeferredDays(deferred, history.missingHistorical);
      await saveHelperDeferredDays(deferred);
      const holeMsg = `Last-90 leftover · ${history.missingHistorical.length} day(s) to import`;
      setKdpHelperRunning(true, holeMsg);
      void appendKdpActivity(holeMsg, "onboarding");
    }
    await saveHelperSyncState(state);
    if (!state.onboardingDone) wakeMode = "processing";

    let totalDays = 0;
    let guard = 0;
    let continueSoon = true;
    let lastSoftError: string | null = null;
    let budgetDeferred = false;
    let remaining = deferredDayLimitForWake(wakeMode);
    const attemptedDays = new Set<string>();
    const steadyAtBeforeTick = state.lastSteadyAtMs;
    let steadyPlanned = false;
    let steadyOk = false;

    while (!budgetDeferred && continueSoon && guard < 16 && remaining > 0 && canStartReportDay(deadlineAtMs)) {
      guard += 1;
      const plan = planSync(new Date(), state, {
        timeZone: tz,
        force: opts.force && guard === 1,
        wakeMode,
      });
      state = plan.nextState;
      continueSoon = wakeMode === "processing" && plan.continueSoon;
      if (plan.ranges.some((range) => range.kind === "steady")) steadyPlanned = true;
      const plannedDays = plan.ranges.flatMap((range) => eachYmd(range.from, range.to));
      if (plannedDays.length) {
        deferred = journalDeferredDays(deferred, plannedDays);
        await saveHelperDeferredDays(deferred);
      }
      await saveHelperSyncState(state);
      if (!plan.due && !continueSoon) break;

      const batch = orderDaysForWake(plannedDays, today, yesterday)
        .filter(ymd => !attemptedDays.has(ymd)).slice(0, remaining);
      for (const ymd of batch) {
        if (!canStartReportDay(deadlineAtMs)) break;
        attemptedDays.add(ymd);
        remaining -= 1;
        setKdpHelperRunning(true, `sync ${ymd}`);
        try {
          await syncOneDay(accountId, ymd, titlesJson, marketplaceTargets, deadlineAtMs);
          deferred = acknowledgeDeferredDays(deferred, [ymd]);
          totalDays += 1;
          if (ymd === today || ymd === yesterday) steadyOk = true;
        } catch (dayError) {
          if (dayError instanceof KdpTaskBudgetExpired) {
            budgetDeferred = true;
            break;
          }
          lastSoftError = dayError instanceof Error ? dayError.message : String(dayError);
          if (isRateLimited(dayError) && (deadlineAtMs == null || deadlineAtMs - Date.now() > RATE_LIMIT_BACKOFF_MS + 4_000)) await sleep(RATE_LIMIT_BACKOFF_MS);
        }
      }
      await saveHelperDeferredDays(deferred);
    }

    // Recover last-90 holes on every wake — never abandon leftover days.
    if (!budgetDeferred) {
      try {
        const floor90 = addDaysYmd(today, -(ONBOARDING_DAYS - 1));
        const holes90 = await cloudMissingDays(accountId, floor90, yesterday, deadlineAtMs);
        if (holes90.length) {
          deferred = journalDeferredDays(deferred, holes90);
          await saveHelperDeferredDays(deferred);
        }
      } catch {
        /* next wake retries */
      }
    }

    // A failed day stays in the journal, but gets another chance on the next wake.
    const queued = orderDaysForWake(deferred, today, yesterday)
      .filter(ymd => !attemptedDays.has(ymd)).slice(0, Math.max(0, remaining));
    for (const ymd of queued) {
      if (budgetDeferred || !canStartReportDay(deadlineAtMs)) break;
      setKdpHelperRunning(true, `deferred: ${ymd}`);
      try {
        await syncOneDay(accountId, ymd, titlesJson, marketplaceTargets, deadlineAtMs);
        deferred = acknowledgeDeferredDays(deferred, [ymd]);
        totalDays += 1;
        if (ymd === today || ymd === yesterday) steadyOk = true;
      } catch (dayError) {
        if (dayError instanceof KdpTaskBudgetExpired) {
          budgetDeferred = true;
          break;
        }
        lastSoftError = dayError instanceof Error ? dayError.message : String(dayError);
        if (isRateLimited(dayError) && (deadlineAtMs == null || deadlineAtMs - Date.now() > RATE_LIMIT_BACKOFF_MS + 4_000)) await sleep(RATE_LIMIT_BACKOFF_MS);
      }
    }
    await saveHelperDeferredDays(deferred);

    // planSync advances lastSteadyAtMs to throttle the in-tick loop. Revert when
    // today/yesterday never imported successfully so Sync does not claim "Completed".
    if (steadyPlanned && !steadyOk) {
      state = { ...state, lastSteadyAtMs: steadyAtBeforeTick };
    }

    if (totalDays > 0 || hasIncompleteNightly(state)) {
      state = { ...state, lastRunYmd: today, lastRunAtMs: Date.now() };
    }
    const nightlyBefore = state.lastNightlyYmd;
    state = sealNightlyIfClear(state, today, deferred);
    await saveHelperSyncState(state);
    if (state.lastNightlyYmd && state.lastNightlyYmd !== nightlyBefore) {
      void appendKdpActivity(
        `Night backfill completed ${state.lastNightlyYmd} · 30 days`,
        "nightly",
      );
    } else if (state.lastSteadyAtMs > 0 && totalDays > 0) {
      void appendKdpActivity(`15 min sync · imported ${totalDays} day(s)`, "steady");
    }

    const leftover = !state.onboardingDone || hasIncompleteNightly(state) || deferred.length > 0;
    const backlog = deferred.length ? ` · ${deferred.length} deferred` : "";
    const leftoverNote =
      leftover && !deferred.length
        ? state.onboardingDone
          ? " · nightly leftover"
          : " · last-90 leftover"
        : "";
    const reportsMessage = totalDays
      ? `Imported ${totalDays} day${totalDays === 1 ? "" : "s"}${backlog}${leftoverNote}`
      : leftover
        ? `Retry queued${backlog}`
        : "Up to date";

    // Paperback list price, printing cost, royalty and BE ACoS share the same
    // account id and exact ASIN catalog as the report import above. Fresh rows
    // are skipped for the catalog-sized verification window; pricing-page saves
    // mark only that setup id dirty, so a normal Import never rewrites every
    // unchanged book.
    let pricingMessage = "";
    let pricingPending = 0;
    let pricingAuthBlocked = false;
    let pricingRetryQueued = false;
    const shortBackgroundWake = AppState.currentState !== "active" && deliveredWakeMode === "recent";
    try {
      // The completed-day journal above still needs to survive this wake.
      // Do not start optional network work after a report exhausted its budget.
      if (budgetDeferred) throw new KdpTaskBudgetExpired();
      setKdpHelperRunning(true, "Checking paperback pricing…");
      const pricing = await syncKdpPaperbackPricing({
        accountId,
        titlesJson,
        booksObj: pricingBooksObj,
        formatRows: pricingFormatRows,
        maxBooks: shortBackgroundWake ? SHORT_PRICING_MAX_BOOKS : undefined,
        deadlineAtMs,
        onboarding: !state.onboardingDone || wakeMode === "processing",
        // Only an open helper is allowed to show Amazon's one-time pricing
        // step-up. Background wakes remain read-only and never navigate.
        allowAuthNavigate: isKdpHelperScreenFocused(),
      });
      pricingPending = Number(pricing.pending || 0);
      pricingAuthBlocked = Boolean(pricing.authRequired);
      if (pricing.authRequired) {
        pricingMessage = " · pricing login required";
      } else if (pricing.synced > 0) {
        pricingMessage = pricingPending
          ? ` · priced ${pricing.synced} · ${pricingPending} left`
          : ` · priced ${pricing.synced}`;
      } else if (pricingPending > 0) {
        pricingMessage = ` · pricing ${pricingPending} left`;
      }
    } catch (pricingError) {
      const message = pricingError instanceof Error ? pricingError.message : String(pricingError);
      pricingRetryQueued = true;
      pricingMessage = pricingError instanceof KdpTaskBudgetExpired
        ? " · background paused; retry queued"
        : " · pricing retry queued";
      void appendKdpActivity(`KDP pricing retry queued · ${message}`, "info");
    }

    const pricingLeftover = pricingPending > 0 && !pricingAuthBlocked;
    const anyLeftover = leftover || pricingLeftover || pricingRetryQueued || Boolean(lastSoftError);
    const doneMessage = `${reportsMessage}${pricingMessage}`;
    setKdpHelperRunning(false, lastSoftError ? `${doneMessage} · ${lastSoftError}` : doneMessage);
    void appendKdpActivity(doneMessage, anyLeftover ? "info" : "steady");
    void publishKdpSyncSnapshot({
      status: pricingAuthBlocked ? "Action required" : anyLeftover ? "Retrying" : "Updated",
      detail: doneMessage,
      isActive: false,
      progress: pricingAuthBlocked ? 0.9 : anyLeftover ? 0.85 : 1,
      completedAtMs: anyLeftover || pricingAuthBlocked ? undefined : Date.now(),
    });
    void import("inteliads-native-sync")
      .then((m) => m.scheduleNativeMetronome(true))
      .catch(() => undefined);
    if (lastSoftError) {
      setKdpHelperError(lastSoftError);
      void appendKdpActivity(lastSoftError, "error");
    }
    return {
      ok: true,
      reason: pricingAuthBlocked
        ? "pricing_auth_required"
        : anyLeftover
          ? "synced_leftover"
          : "synced",
      days: totalDays,
      wakeMode,
    };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (e instanceof KdpTaskBudgetExpired) {
      setKdpHelperRunning(false, "Background budget deferred; checkpoint retained");
      await publishKdpSyncSnapshot({ status: "Retrying", detail: "Background budget deferred", isActive: false });
      return { ok: true, reason: "budget_deferred", wakeMode };
    }
    setKdpHelperError(message);
    setKdpHelperRunning(false, message);
    void appendKdpActivity(message, "error");
    void publishKdpSyncSnapshot({
      status: "Error",
      detail: message,
      isActive: false,
    });
    void import("inteliads-native-sync")
      .then((m) => m.scheduleNativeMetronome(true))
      .catch(() => undefined);
    return { ok: false, reason: message, wakeMode };
  }
}

export async function onKdpRoyaltySourceChanged(source: KdpRoyaltySource): Promise<void> {
  if (!isIosHelperEnabled(source)) {
    setKdpHelperRunning(false, "iPhone helper off");
    return;
  }
  try {
    const { ensureBackgroundRefreshRegistered } = await import("../notifications");
    await ensureBackgroundRefreshRegistered();
  } catch {
    /* registration is best-effort; tick still runs */
  }
  await runKdpIosHelperTick("enable", { force: true });
}
