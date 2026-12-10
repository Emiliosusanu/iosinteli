import { shouldRetryRead } from "@/src/lib/readRequest";
import React, { createContext, useContext, useState, useEffect, useMemo, useCallback, useRef } from "react";
import { Alert, AppState } from "react-native";
import { storage } from "@/src/utils/storage";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ADMIN_FILTER_KEY, fetchAmazonProfiles, fetchUserSettings, saveUserSetting } from "../lib/queries";
import { fetchNestUsers, type NestUser } from "../lib/mutations";
import { hasNestToken, NestApiError } from "../lib/rulesApi";
import { AmazonProfile, DateRange } from "../lib/types";
import { sharedMarketProfileIds } from "../lib/overviewMarketplace";
import { profileSelectionMustReset } from "../lib/profileSelectionIdentity";
import { withQueryTimeout } from "../lib/queryTimeout";
import { markPerf } from "../lib/perf";
import { normalizeDateRange, rangePresets } from "../lib/format";
import { useDateRangeRollover } from "../hooks/useDateRangeRollover";
import { useAuth } from "./AuthContext";
import { configureNotifications, registerForPushAsync, clearNotificationIdentity, installBackgroundSyncWakeHandlers, runAlertCheck, subscribeNotificationRefresh } from "../lib/notifications";
import { anyNotificationPrefEnabled } from "../lib/notificationContract";
import { pickEntityCooldownHours } from "../lib/bidCooldown";
import { DEFAULT_KDP_ROYALTY_SOURCE, isIosHelperEnabled, normalizeKdpRoyaltySource, type KdpRoyaltySource } from "../lib/kdp/source";
import { getKdpRoyaltySource, setKdpRoyaltySource as persistKdpRoyaltySource } from "../lib/kdp/sourceStore";
import {
  coalesceExactHarvestBid,
  DEFAULT_EXACT_HARVEST_BID,
  EXACT_HARVEST_BID_SETTING_KEY,
} from "../lib/exactHarvestBid";
import {
  NEST_DISABLED_VIEW_MESSAGE,
  NEST_DISABLED_VIEW_TITLE,
  displayCurrencyOfSelection,
  planSelectAllEnabled,
  planSelectAllSameCurrency,
  planViewToggle,
  profileEnabled,
} from "../lib/accountsUi";

const STORAGE_KEYS = {
  selectedProfiles: "inteliads.selectedProfiles",
  lastUserId: "inteliads.lastUserId",
  dateRange: "inteliads.dateRange",
  royaltyRate: "inteliads.royaltyRate",
  notifications: "inteliads.notifications",
  /** One-shot: flip mass-safe all-off installs to the current ON defaults. */
  notificationsEnabledBundle: "inteliads.notifications.enabledBundle.v1",
  exactHarvestBid: "inteliads.exactHarvestBid",
};

export interface NotificationPrefs {
  newOrder: boolean;
  bookAttention: boolean;
  campaignSpend: boolean;
  spendThreshold: number;
  dailyDigest: boolean;
  includeKdpNet: boolean;
  kdpDataStale: boolean;
}

/** Mass-use defaults: alerts ON; Nest owns morning digest + new orders when synced. */
const DEFAULT_NOTIFICATIONS: NotificationPrefs = {
  newOrder: true,
  bookAttention: true,
  campaignSpend: true,
  spendThreshold: 25,
  dailyDigest: true,
  includeKdpNet: true,
  kdpDataStale: true,
};

/** Map Nest `dailyReport` onto the iOS `dailyDigest` switch so remote prefs stay honest. */
function coalesceNotificationPrefs(
  raw: Record<string, unknown>,
  base: NotificationPrefs = DEFAULT_NOTIFICATIONS,
): NotificationPrefs {
  const dailyDigest =
    typeof raw.dailyDigest === "boolean"
      ? raw.dailyDigest
      : typeof raw.dailyReport === "boolean"
        ? raw.dailyReport
        : base.dailyDigest;
  return {
    newOrder: typeof raw.newOrder === "boolean" ? raw.newOrder : base.newOrder,
    bookAttention: typeof raw.bookAttention === "boolean" ? raw.bookAttention : base.bookAttention,
    campaignSpend: typeof raw.campaignSpend === "boolean" ? raw.campaignSpend : base.campaignSpend,
    spendThreshold:
      typeof raw.spendThreshold === "number" && Number.isFinite(raw.spendThreshold)
        ? raw.spendThreshold
        : base.spendThreshold,
    dailyDigest,
    includeKdpNet: typeof raw.includeKdpNet === "boolean" ? raw.includeKdpNet : base.includeKdpNet,
    kdpDataStale: typeof raw.kdpDataStale === "boolean" ? raw.kdpDataStale : base.kdpDataStale,
  };
}

interface AppContextType {
  profiles: AmazonProfile[];
  profilesLoading: boolean;
  profilesFetching: boolean;
  profilesError: boolean;
  refetchProfiles: () => void;
  adminUsers: NestUser[];
  adminUsersLoading: boolean;
  adminUsersError: boolean;
  isAdminViewer: boolean;
  adminFilterUserId: string | null;
  setAdminFilterUserId: (id: string | null) => void;
  selectedProfileIds: string[];
  setSelectedProfileIds: (ids: string[]) => void;
  selectMarket: (country: string | null) => void;
  toggleProfile: (id: string) => void;
  selectAllProfiles: () => void;
  selectedProfiles: AmazonProfile[];
  primaryCurrency: string;
  dateRange: DateRange;
  setDateRange: (range: DateRange) => void;
  royaltyRate: number;
  setRoyaltyRate: (rate: number) => void;
  defaultExactBid: number;
  setDefaultExactBid: (bid: number) => void;
  kdpRoyaltySource: KdpRoyaltySource;
  setKdpRoyaltySource: (source: KdpRoyaltySource) => void;
  notifications: NotificationPrefs;
  setNotifications: (n: NotificationPrefs) => void;
  notificationRuntime: {
    permission: "granted" | "denied" | "undetermined";
    backgroundRegistered: boolean;
    pushRegistered: boolean;
  };
  /** Server `entity_cooldown_hours` (default 48). Bid chips must not invent a window. */
  entityCooldownHours: number;
}

const AppContext = createContext<AppContextType | undefined>(undefined);

export function AppProvider({ children }: { children: React.ReactNode }) {
  const queryClient = useQueryClient();
  const { state: authState, user, guestMode } = useAuth();
  const [selectedProfileIds, setSelectedProfileIdsState] = useState<string[]>([]);
  const [adminFilterUserId, setAdminFilterUserIdState] = useState<string | null>(null);
  const [dateRange, setDateRangeState] = useState<DateRange>(rangePresets().thisMonth);
  const [royaltyRate, setRoyaltyRateState] = useState<number>(0);
  const [defaultExactBid, setDefaultExactBidState] = useState<number>(DEFAULT_EXACT_HARVEST_BID);
  const [kdpRoyaltySource, setKdpRoyaltySourceState] = useState<KdpRoyaltySource>(DEFAULT_KDP_ROYALTY_SOURCE);
  const [notifications, setNotificationsState] = useState<NotificationPrefs>(DEFAULT_NOTIFICATIONS);
  const [notificationRuntime, setNotificationRuntime] = useState({
    permission: "undetermined" as "granted" | "denied" | "undetermined",
    backgroundRegistered: false,
    pushRegistered: false,
  });
  const [hydrated, setHydrated] = useState(false);
  const prevUserIdRef = useRef<string | null | undefined>(undefined);
  const dateRangeRevisionRef = useRef(0);

  // Hydrate persisted values
  useEffect(() => {
    (async () => {
      const dateRangeRevision = dateRangeRevisionRef.current;
      const [ids, dr, nf, filterUser, kdpSource, exactBidRaw, lastUserId] = await Promise.all([
        storage.getItem(STORAGE_KEYS.selectedProfiles, ""),
        storage.getItem(STORAGE_KEYS.dateRange, ""),
        storage.getItem(STORAGE_KEYS.notifications, ""),
        storage.getItem(ADMIN_FILTER_KEY, ""),
        getKdpRoyaltySource(),
        storage.getItem(STORAGE_KEYS.exactHarvestBid, ""),
        storage.getItem(STORAGE_KEYS.lastUserId, ""),
      ]);
      setKdpRoyaltySourceState(normalizeKdpRoyaltySource(kdpSource));
      if (typeof lastUserId === "string" && lastUserId && typeof filterUser === "string" && filterUser.length > 0) {
        setAdminFilterUserIdState(filterUser);
      }
      if (ids && typeof ids === "string") {
        try {
          const parsed = JSON.parse(ids);
          if (Array.isArray(parsed)) setSelectedProfileIdsState(parsed);
        } catch {}
      }
      if (typeof lastUserId === "string" && lastUserId.length > 0) {
        prevUserIdRef.current = lastUserId;
      }
      if (dr && typeof dr === "string" && dateRangeRevisionRef.current === dateRangeRevision) {
        try {
          const parsed = JSON.parse(dr);
          if (parsed?.start && parsed?.end) {
            const normalized = normalizeDateRange(parsed);
            setDateRangeState(normalized);
            void storage.setItem(STORAGE_KEYS.dateRange, JSON.stringify(normalized));
          }
        } catch {}
      }
      if (nf && typeof nf === "string") {
        try {
          const parsed = JSON.parse(nf);
          if (parsed && typeof parsed === "object") {
            const bundle = await storage.getItem(STORAGE_KEYS.notificationsEnabledBundle, "");
            if (!bundle) {
              // Prior mass-safe default was all-off; enable the full alert set once.
              setNotificationsState(DEFAULT_NOTIFICATIONS);
              void storage.setItem(STORAGE_KEYS.notifications, JSON.stringify(DEFAULT_NOTIFICATIONS));
              void storage.setItem(STORAGE_KEYS.notificationsEnabledBundle, "1");
            } else {
              setNotificationsState(coalesceNotificationPrefs(parsed as Record<string, unknown>));
            }
          }
        } catch {}
      } else {
        void storage.setItem(STORAGE_KEYS.notificationsEnabledBundle, "1");
      }
      if (exactBidRaw != null && exactBidRaw !== "") {
        setDefaultExactBidState(coalesceExactHarvestBid(exactBidRaw));
      }
      setHydrated(true);
    })();
  }, []);

  // Do not treat the normal cold-start null -> authenticated transition as an
  // account switch. Only a real user-to-user change or explicit sign-out clears
  // the persisted scope.
  useEffect(() => {
    if (!hydrated) return;
    const prevId = prevUserIdRef.current;
    const currId = user?.id ?? null;
    if (authState === "loading") return;
    const clearUserScopedState = () => {
      setSelectedProfileIdsState([]);
      setAdminFilterUserIdState(null);
      setNotificationsState(DEFAULT_NOTIFICATIONS);
      void storage.setItem(STORAGE_KEYS.selectedProfiles, JSON.stringify([]));
      void storage.setItem(STORAGE_KEYS.notifications, JSON.stringify(DEFAULT_NOTIFICATIONS));
      void storage.removeItem(ADMIN_FILTER_KEY);
      void clearNotificationIdentity();
    };
    if (profileSelectionMustReset(prevId, currId, authState)) clearUserScopedState();
    if (authState === "unauthenticated") {
      prevUserIdRef.current = null;
      void storage.removeItem(STORAGE_KEYS.lastUserId);
      return;
    }
    if (currId) {
      prevUserIdRef.current = currId;
      void storage.setItem(STORAGE_KEYS.lastUserId, currId);
    }
  }, [authState, user?.id, hydrated]);

  const { data: nestReady = false, isFetched: nestTokenFetched } = useQuery({
    queryKey: ["nest-token", user?.id ?? "guest"],
    queryFn: () => withQueryTimeout(hasNestToken(), 3_000),
    enabled: !!user?.id && authState === "authenticated" && !guestMode,
    staleTime: 15_000,
    retry: shouldRetryRead,
  });

  useEffect(() => {
    if (!hydrated || !nestTokenFetched || nestReady || !adminFilterUserId) return;
    setAdminFilterUserIdState(null);
    void storage.removeItem(ADMIN_FILTER_KEY);
  }, [hydrated, nestTokenFetched, nestReady, adminFilterUserId]);

  const adminUsersQuery = useQuery({
    queryKey: ["admin-users", user?.id],
    queryFn: fetchNestUsers,
    enabled: !!user?.id && authState === "authenticated" && !guestMode && nestReady,
    retry: shouldRetryRead,
    staleTime: 5 * 60_000,
  });
  const adminUsers = adminUsersQuery.data ?? [];
  const isAdminViewer = adminUsersQuery.isSuccess || !!adminFilterUserId;

  const customers = useMemo(
    () => adminUsers.filter((candidate) => !candidate.isAdmin && candidate.id !== user?.id),
    [adminUsers, user?.id],
  );

  useEffect(() => {
    if (!hydrated || !adminUsersQuery.isSuccess) return;
    if (customers.length === 0) return;
    if (adminFilterUserId && customers.some((candidate) => candidate.id === adminFilterUserId)) return;
    setAdminFilterUserIdState(customers[0].id);
    void storage.setItem(ADMIN_FILTER_KEY, customers[0].id);
  }, [hydrated, adminUsersQuery.isSuccess, customers, adminFilterUserId]);

  useEffect(() => {
    const error = adminUsersQuery.error;
    if (!(error instanceof NestApiError) || (error.status !== 401 && error.status !== 403)) return;
    if (!adminFilterUserId) return;
    setAdminFilterUserIdState(null);
    void storage.removeItem(ADMIN_FILTER_KEY);
  }, [adminUsersQuery.error, adminFilterUserId]);

  // Seller profile reads are independent of the optional admin customer list.
  // Only an explicit admin customer view waits for the admin query/token.
  const waitingForCustomer =
    !!adminFilterUserId &&
    !guestMode &&
    (!nestTokenFetched || (nestReady && !adminUsersQuery.isFetched));

  const {
    data: profiles = [],
    isLoading: profilesLoading,
    isFetching: profilesFetching,
    isError: profilesError,
    refetch: refetchProfiles,
    isFetchedAfterMount: profilesFetchedAfterMount,
    isSuccess: profilesSuccess,
    dataUpdatedAt: profilesUpdatedAt,
  } = useQuery({
    queryKey: ["amazon-profiles", user?.id ?? "guest", adminFilterUserId ?? "self"],
    queryFn: ({ signal }) => fetchAmazonProfiles(user?.id, isAdminViewer ? adminFilterUserId : null, signal),
    enabled: authState === "authenticated" && hydrated && !waitingForCustomer &&
      (guestMode || !adminFilterUserId || nestTokenFetched),
    staleTime: 60_000,
    refetchOnMount: "always",
    retry: shouldRetryRead,
  });

  const profileReadMarkRef = useRef("");
  useEffect(() => {
    if (!hydrated || authState !== "authenticated" || !profilesSuccess || profilesError) return;
    const source = profilesFetchedAfterMount ? "server" : "cache";
    const key = `${user?.id}:${adminFilterUserId}:${profilesUpdatedAt}:${source}`;
    if (profileReadMarkRef.current === key) return;
    profileReadMarkRef.current = key;
    markPerf(`profiles.${source}`);
  }, [hydrated, authState, profilesSuccess, profilesError, profilesFetchedAfterMount,
    profilesUpdatedAt, user?.id, adminFilterUserId]);

  // Load persisted settings from user_settings table (read-only, cross-device)
  const { data: remoteSettings } = useQuery({
    queryKey: ["user-settings", user?.id],
    queryFn: () => fetchUserSettings(user!.id),
    enabled: !!user?.id && hydrated,
    staleTime: 300_000,
  });

  // Apply remote settings — Supabase values override AsyncStorage defaults
  useEffect(() => {
    if (!remoteSettings) return;
    const rr =
      remoteSettings["royaltyRate"] ??
      remoteSettings["royalty_rate"] ??
      remoteSettings["breakEvenAcos"] ??
      remoteSettings["break_even_acos"] ??
      remoteSettings["targetAcos"] ??
      remoteSettings["target_acos"];
    const rate = Number(rr);
    if (Number.isFinite(rate) && rate > 0 && rate <= 100) setRoyaltyRateState(rate);
    const exactBid =
      remoteSettings[EXACT_HARVEST_BID_SETTING_KEY] ??
      remoteSettings["exact_harvest_bid"] ??
      remoteSettings["defaultExactBid"];
    if (exactBid != null && exactBid !== "") {
      setDefaultExactBidState(coalesceExactHarvestBid(exactBid));
    }
    const nf = remoteSettings["notifications"];
    if (nf && typeof nf === "object") {
      setNotificationsState((prev) =>
        coalesceNotificationPrefs(nf as Record<string, unknown>, prev),
      );
    }
  }, [remoteSettings]);

  useEffect(() => {
    if (!hydrated || !user?.id) return;
    let cancelled = false;
    configureNotifications(notifications, { requestPermission: false })
      .then(async (runtime) => {
        if (cancelled) return;
        setNotificationRuntime({ ...runtime, pushRegistered: false });
        if (runtime.permission !== "granted") return;
        const push = await registerForPushAsync();
        if (cancelled) return;
        setNotificationRuntime({ ...runtime, pushRegistered: !!push.token });
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [hydrated, notifications, user?.id]);

  useEffect(() => {
    installBackgroundSyncWakeHandlers();
  }, []);

  // A push just landed: repaint any open financial/Ads screens immediately
  // instead of waiting for the query to go stale (~45s).
  useEffect(() => {
    const unsub = subscribeNotificationRefresh(() => {
      void import("../lib/backgroundFinancialSync").then(({ backgroundFinancialQueryRoots }) => {
        const roots = backgroundFinancialQueryRoots();
        const adsPrefixes = [
          "mobile-overview",
          "top-campaigns",
          "campaigns-list",
          "campaign-metrics",
          "top-books",
          "products-range",
          "bleeding-keywords",
          "overview-ad-groups",
          "search-terms",
          "ads-engine-",
        ];
        void queryClient.invalidateQueries({
          predicate: (query) => {
            const key = query.queryKey[0];
            if (typeof key !== "string") return false;
            return roots.includes(key) || adsPrefixes.some((prefix) => key.startsWith(prefix));
          },
          refetchType: "active",
        });
      });
    });
    return () => unsub();
  }, [queryClient]);

  useEffect(() => {
    let unsub = () => {};
    void import("../lib/bulkOutbox").then(({ subscribeBulkOutboxDrain }) => {
      unsub = subscribeBulkOutboxDrain((result) => {
        if (result.succeeded <= 0 && result.failedPermanent <= 0 && !(result.failedItems?.length)) return;

        // Permanent Amazon rejects must undo optimistic bids/state — never leave a fake value painted.
        if (result.failedItems?.length) {
          void import("../lib/invalidateAds").then(({ revertOptimisticEntityBid, revertOptimisticEntityState }) => {
            for (const item of result.failedItems) {
              if (item.action === "set_bid" || item.action === "bid_delta") {
                if (item.entityKind === "keyword" || item.entityKind === "product_target") {
                  revertOptimisticEntityBid(
                    queryClient,
                    item.entityKind,
                    item.entityId,
                    item.previousBid ?? null,
                  );
                }
              } else if (item.action === "pause" || item.action === "enable") {
                if (item.previousEnabled != null) {
                  const kind =
                    item.entityKind === "keyword"
                      ? "keyword"
                      : item.entityKind === "product_target"
                        ? "product_target"
                        : "campaign";
                  revertOptimisticEntityState(queryClient, kind, item.entityId, item.previousEnabled);
                }
              }
            }
          });
          const n = result.failedItems.length;
          const detail = result.failedItems[0]?.lastError?.trim();
          const restoredAny = result.failedItems.some(
            (item) =>
              ((item.action === "set_bid" || item.action === "bid_delta") &&
                item.previousBid != null &&
                Number.isFinite(Number(item.previousBid))) ||
              ((item.action === "pause" || item.action === "enable") && item.previousEnabled != null),
          );
          void import("../lib/bulkOutboxContract").then(
            ({ bulkFailureAlertBody, bulkFailureAlertTitle, classifyBulkFailureSource }) => {
              const sources = result.failedItems.map((item) =>
                classifyBulkFailureSource(item.lastError),
              );
              const dominant =
                sources.every((s) => s === "stale_or_unowned")
                  ? "stale_or_unowned"
                  : sources.every((s) => s === "amazon")
                    ? "amazon"
                    : sources.includes("stale_or_unowned") && !sources.includes("amazon")
                      ? "stale_or_unowned"
                      : sources.includes("amazon") && !sources.includes("stale_or_unowned")
                        ? "amazon"
                        : "other";
              // Amazon rejected / Nest not-found titles come from bulkFailureAlertTitle.
              Alert.alert(
                bulkFailureAlertTitle(n, dominant),
                bulkFailureAlertBody({ detail, source: dominant, restoredAny }),
              );
            },
          );
        }

        void queryClient.invalidateQueries({
          predicate: (query) => {
            const key = query.queryKey[0];
            return (
              typeof key === "string" &&
              (key.startsWith("targeting-") ||
                key.startsWith("campaign") ||
                key.startsWith("keyword") ||
                key.startsWith("product-target") ||
                key.startsWith("ad-group") ||
                key === "ad-groups")
            );
          },
          refetchType: "active",
        });
      });
    });
    return () => unsub();
  }, [queryClient]);

  // Resume: dual-source refresh (Ads API + linked KDP from cloud), evaluate local
  // alerts, and invalidate active financial reads so cache paints fast overnight.
  useEffect(() => {
    if (!hydrated || !user?.id) return;
    const sub = AppState.addEventListener("change", (next) => {
      if (next === "background") {
        void import("../lib/bulkOutbox").then(({ drainBulkOutbox }) => drainBulkOutbox());
        void import("../lib/nestBulkJobs").then(({ refreshOpenNestBulkJobs }) => refreshOpenNestBulkJobs());
        void import("../lib/kdp/importer").then(({ runKdpIosHelperTick }) =>
          runKdpIosHelperTick("background", { profileIds: selectedProfileIds }),
        );
        return;
      }
      if (next === "inactive") {
        void import("../lib/bulkOutbox").then(({ drainBulkOutbox }) => drainBulkOutbox());
        void import("../lib/nestBulkJobs").then(({ refreshOpenNestBulkJobs }) => refreshOpenNestBulkJobs());
        return;
      }
      if (next === "active") {
        void (async () => {
          const { runDualSourceBackgroundRefresh, backgroundFinancialQueryRoots } = await import(
            "../lib/backgroundFinancialSync"
          );
          await runDualSourceBackgroundRefresh("foreground", { force: true });
          const { runKdpIosHelperTick } = await import("../lib/kdp/importer");
          await runKdpIosHelperTick("foreground", { profileIds: selectedProfileIds });
          void runAlertCheck("foreground");
          const { drainBulkOutbox } = await import("../lib/bulkOutbox");
          void drainBulkOutbox();
          // Nest durable bulk jobs continue server-side while the app is closed —
          // poll on resume so optimistic paint can revert permanent fails.
          void import("../lib/nestBulkJobs").then(async ({ refreshOpenNestBulkJobs }) => {
            try {
              const { newlyCompleted } = await refreshOpenNestBulkJobs();
              if (!newlyCompleted.length) return;
              const { revertOptimisticEntityBid, revertOptimisticEntityState } = await import(
                "../lib/invalidateAds"
              );
              const {
                bulkFailureAlertBody,
                bulkFailureAlertTitle,
                canRestoreBulkRevertItem,
                classifyBulkFailureSource,
                nestBulkConfirmedSucceeded,
                nestBulkRevertPlan,
                nestBulkSkipAlert,
                shouldRevertNestBulkEntity,
              } = await import("../lib/bulkOutboxContract");
              for (const done of newlyCompleted) {
                const plan = nestBulkRevertPlan({
                  failedIds: done.failedIds,
                  permanentFailIds: done.permanentFailIds,
                  skippedIds: done.skippedIds,
                  resultFailed: done.resultFailed,
                  resultSucceeded: done.resultSucceeded,
                  resultSkipped: done.resultSkipped,
                });
                let restoredAny = false;
                for (const revert of done.revertItems || []) {
                  if (!shouldRevertNestBulkEntity(revert.entityId, plan)) continue;
                  if (!canRestoreBulkRevertItem(revert)) continue;
                  if (revert.action === "pause" || revert.action === "enable") {
                    revertOptimisticEntityState(
                      queryClient,
                      done.entityKind,
                      revert.entityId,
                      revert.previousEnabled as boolean,
                    );
                    restoredAny = true;
                  } else {
                    revertOptimisticEntityBid(
                      queryClient,
                      done.entityKind,
                      revert.entityId,
                      revert.previousBid ?? null,
                    );
                    restoredAny = true;
                  }
                }
                const failCount =
                  done.failedIds?.length ||
                  done.permanentFailIds?.length ||
                  done.resultFailed ||
                  0;
                if (failCount > 0) {
                  const detail = done.permanentMessages?.[0] || done.lastError || null;
                  const sources = (done.permanentMessages || [detail]).map((m) =>
                    classifyBulkFailureSource(m),
                  );
                  const dominant =
                    sources.every((s) => s === "stale_or_unowned")
                      ? "stale_or_unowned"
                      : sources.every((s) => s === "amazon")
                        ? "amazon"
                        : sources.includes("stale_or_unowned") && !sources.includes("amazon")
                          ? "stale_or_unowned"
                          : sources.includes("amazon") && !sources.includes("stale_or_unowned")
                            ? "amazon"
                            : "other";
                  Alert.alert(
                    bulkFailureAlertTitle(failCount, dominant),
                    bulkFailureAlertBody({
                      detail,
                      source: dominant,
                      restoredAny,
                    }),
                  );
                } else if ((done.resultSkipped ?? done.skippedIds?.length ?? 0) > 0) {
                  const skipAlert = nestBulkSkipAlert({
                    succeeded: nestBulkConfirmedSucceeded({
                      succeeded: done.resultSucceeded,
                    }),
                    skipped: done.resultSkipped ?? done.skippedIds?.length ?? 0,
                    restoredAny,
                  });
                  Alert.alert(skipAlert.title, skipAlert.body);
                }
              }
            } catch {
              // Resume polling is best-effort; Targets screen also refreshes.
            }
          });
          void queryClient.invalidateQueries({
            predicate: (query) => {
              const key = query.queryKey[0];
              return typeof key === "string" && backgroundFinancialQueryRoots().includes(key);
            },
            refetchType: "active",
          });
          // Prefetch Create catalog while Overview is open so Create doesn't cold-start Nest.
          void import("../lib/backgroundFinancialSync").then(({ warmCampaignCreationBooksCache }) =>
            warmCampaignCreationBooksCache(),
          );
        })();
      }
    });
    return () => sub.remove();
  }, [hydrated, queryClient, user?.id, selectedProfileIds]);

  // Always register the ~15m BG metronome when signed in (Ads refresh + KDP wakes).
  // The JS interval only ticks the iPhone KDP helper while that source is selected.
  useEffect(() => {
    if (!hydrated || !user?.id) return;
    void import("../lib/notifications").then(async (m) => {
      await m.ensureBackgroundRefreshRegistered();
      // Silent KDP / server pushes need a live APNs token.
      await m.registerForPushAsync({ requestPermission: true });
    });
    if (!isIosHelperEnabled(kdpRoyaltySource)) return;
    let active = true;
    const tick = (reason: "foreground" | "interval") => {
      // Suspended intervals may be released with a native wake. Let the
      // TaskManager consumer own its kind, deadline and single-flight slot.
      if (AppState.currentState !== "active") return;
      void import("../lib/kdp/importer").then(async (m) => {
        if (!active || AppState.currentState !== "active") return;
        await m.runKdpIosHelperTick(reason, { profileIds: selectedProfileIds });
      }).catch(() => {});
    };
    tick("foreground");
    const id = setInterval(() => tick("interval"), 15 * 60_000);
    return () => {
      active = false;
      clearInterval(id);
    };
  }, [hydrated, user?.id, kdpRoyaltySource, selectedProfileIds]);

  // Keep local profile selection aligned with the live Supabase-linked profiles.
  useEffect(() => {
    if (!hydrated) return;
    if (profiles.length === 0) return;
    const availableIds = new Set(profiles.map((p) => p.id));
    const enabledIds = profiles
      .filter((p) => profileEnabled(p))
      .map((p) => p.id);
    const selectableIds = enabledIds.length > 0 ? new Set(enabledIds) : availableIds;
    const validSelectedProfiles = profiles.filter(
      (profile) =>
        (selectedProfileIds.includes(profile.id) || selectedProfileIds.includes(profile.profile_id)) &&
        selectableIds.has(profile.id),
    );
    const validSelectedIds = validSelectedProfiles.map((profile) => profile.id);
    const dataBackedIds = profiles
      .filter((p) => (p.campaign_count ?? 0) > 0 || (p.kdp_account_count ?? 0) > 0)
      .map((p) => p.id);
    const defaultCandidateIds = enabledIds.length > 0
      ? enabledIds
      : dataBackedIds.length > 0
        ? dataBackedIds
        : profiles.map((profile) => profile.id);
    const defaultIds = profiles
      .filter((profile) => defaultCandidateIds.includes(profile.id))
      .map((profile) => profile.id);
    const nextIds = validSelectedIds.length > 0 ? validSelectedIds : defaultIds;
    const changed =
      nextIds.length !== selectedProfileIds.length ||
      nextIds.some((id, index) => id !== selectedProfileIds[index]);

    if (changed) {
      setSelectedProfileIdsState(nextIds);
      void storage.setItem(STORAGE_KEYS.selectedProfiles, JSON.stringify(nextIds));
    }
  }, [profiles, hydrated, selectedProfileIds]);

  const setSelectedProfileIds = useCallback((ids: string[]) => {
    setSelectedProfileIdsState(ids);
    void storage.setItem(STORAGE_KEYS.selectedProfiles, JSON.stringify(ids));
  }, []);

  const setAdminFilterUserId = useCallback((id: string | null) => {
    setAdminFilterUserIdState(id);
    if (id) void storage.setItem(ADMIN_FILTER_KEY, id);
    else void storage.removeItem(ADMIN_FILTER_KEY);
    setSelectedProfileIdsState([]);
    void storage.setItem(STORAGE_KEYS.selectedProfiles, JSON.stringify([]));
    // Drop customer-scoped finance/list caches so the next customer never
    // briefly inherits the previous one's entities or period totals.
    void queryClient.invalidateQueries({ queryKey: ["amazon-profiles"] });
    void queryClient.invalidateQueries({
      predicate: (query) => {
        const key = query.queryKey[0];
        return (
          typeof key === "string" &&
          (key.startsWith("campaign") ||
            key.startsWith("targeting-") ||
            key.startsWith("top-") ||
            key.startsWith("products") ||
            key.startsWith("kdp-") ||
            key.startsWith("mobile-overview") ||
            key.startsWith("placement-") ||
            key.startsWith("search-terms") ||
            key.startsWith("bleeding-") ||
            key.startsWith("overview-") ||
            key.startsWith("hourly-") ||
            key.startsWith("rule-") ||
            key === "optimization-rules" ||
            key === "all-campaign-budgets" ||
            key === "sync-logs" ||
            key === "today-execution-stats")
        );
      },
    });
  }, [queryClient]);

  const toggleProfile = useCallback(
    (id: string) => {
      const plan = planViewToggle({
        profileId: id,
        profiles,
        selectedProfileIds,
      });

      if (plan.kind === "remove" || plan.kind === "add") {
        setSelectedProfileIds(plan.nextIds);
        return;
      }

      if (plan.kind === "nest_disabled") {
        Alert.alert(NEST_DISABLED_VIEW_TITLE, NEST_DISABLED_VIEW_MESSAGE);
      }
    },
    [profiles, selectedProfileIds, setSelectedProfileIds],
  );

  const selectAllProfiles = useCallback(() => {
    const next =
      typeof planSelectAllSameCurrency === "function"
        ? planSelectAllEnabled({ profiles, selectedProfileIds })
        : profiles.filter((profile) => profileEnabled(profile)).map((profile) => profile.id);
    setSelectedProfileIds(next);
  }, [profiles, selectedProfileIds, setSelectedProfileIds]);

  const selectMarket = useCallback((country: string | null) => {
    const ids = sharedMarketProfileIds(profiles, country);
    if (ids.length > 0) setSelectedProfileIds(ids);
  }, [profiles, setSelectedProfileIds]);

  const setDateRange = useCallback((range: DateRange) => {
    dateRangeRevisionRef.current += 1;
    const normalized = normalizeDateRange(range);
    setDateRangeState(normalized);
    void storage.setItem(STORAGE_KEYS.dateRange, JSON.stringify(normalized));
  }, []);

  useDateRangeRollover(dateRange, hydrated, setDateRange);

  const setRoyaltyRate = useCallback((rate: number) => {
    setRoyaltyRateState(rate);
    void storage.setItem(STORAGE_KEYS.royaltyRate, rate);
  }, []);

  const setDefaultExactBid = useCallback((bid: number) => {
    const next = coalesceExactHarvestBid(bid);
    setDefaultExactBidState(next);
    void storage.setItem(STORAGE_KEYS.exactHarvestBid, String(next));
    if (user?.id) void saveUserSetting(user.id, EXACT_HARVEST_BID_SETTING_KEY, next);
  }, [user?.id]);

  const setKdpRoyaltySource = useCallback((source: KdpRoyaltySource) => {
    const next = normalizeKdpRoyaltySource(source);
    setKdpRoyaltySourceState(next);
    void persistKdpRoyaltySource(next);
    // Enabling the iPhone helper kicks onboarding immediately; disabling stops it.
    void import("../lib/kdp/importer")
      .then((m) => m.onKdpRoyaltySourceChanged(next))
      .catch(() => {});
  }, []);

  const setNotifications = useCallback((n: NotificationPrefs) => {
    setNotificationsState(n);
    void storage.setItem(STORAGE_KEYS.notifications, JSON.stringify(n));
    if (user?.id) void saveUserSetting(user.id, "notifications", n);
    const wants = anyNotificationPrefEnabled(n);
    void configureNotifications(n, { requestPermission: wants });
  }, [user?.id]);

  const selectedProfiles = useMemo(
    () => profiles.filter((p) => selectedProfileIds.includes(p.id)),
    [profiles, selectedProfileIds],
  );

  const primaryCurrency = useMemo(
    () => displayCurrencyOfSelection(profiles, selectedProfileIds),
    [profiles, selectedProfileIds],
  );

  const entityCooldownHours = useMemo(
    () => pickEntityCooldownHours(remoteSettings as Record<string, unknown> | undefined),
    [remoteSettings],
  );

  const scopeLoading = authState === "loading" || !hydrated || profilesLoading || waitingForCustomer;

  const value = useMemo(
    () => ({
      profiles,
      profilesLoading: scopeLoading,
      profilesFetching,
      profilesError,
      refetchProfiles,
      adminUsers,
      adminUsersLoading: adminUsersQuery.isLoading || waitingForCustomer,
      adminUsersError:
        adminUsersQuery.isError &&
        !(adminUsersQuery.error instanceof NestApiError &&
          (adminUsersQuery.error.status === 401 || adminUsersQuery.error.status === 403)),
      isAdminViewer,
      adminFilterUserId,
      setAdminFilterUserId,
      selectedProfileIds,
      setSelectedProfileIds,
      selectMarket,
      toggleProfile,
      selectAllProfiles,
      selectedProfiles,
      primaryCurrency,
      dateRange,
      setDateRange,
      royaltyRate,
      setRoyaltyRate,
      defaultExactBid,
      setDefaultExactBid,
      kdpRoyaltySource,
      setKdpRoyaltySource,
      notifications,
      setNotifications,
      notificationRuntime,
      entityCooldownHours,
    }),
    [
      profiles,
      scopeLoading,
      profilesFetching,
      profilesError,
      refetchProfiles,
      adminUsers,
      adminUsersQuery.isLoading,
      adminUsersQuery.isError,
      adminUsersQuery.error,
      waitingForCustomer,
      isAdminViewer,
      adminFilterUserId,
      setAdminFilterUserId,
      selectedProfileIds,
      setSelectedProfileIds,
      selectMarket,
      toggleProfile,
      selectAllProfiles,
      selectedProfiles,
      primaryCurrency,
      dateRange,
      setDateRange,
      royaltyRate,
      setRoyaltyRate,
      defaultExactBid,
      setDefaultExactBid,
      kdpRoyaltySource,
      setKdpRoyaltySource,
      notifications,
      setNotifications,
      notificationRuntime,
      entityCooldownHours,
    ],
  );

  return (
    <AppContext.Provider value={value}>
      {children}
    </AppContext.Provider>
  );
}

export function useApp() {
  const ctx = useContext(AppContext);
  if (!ctx) throw new Error("useApp must be used within AppProvider");
  return ctx;
}
