/**
 * One registry for every report type, so the scheduled functions, the
 * on-demand route and the "Send a report now" action all generate, store and
 * mail a report the same way.
 *
 * The crons and the action don't build reports themselves: they start the
 * `send-report` workflow and return at once. Building a report on a busy store
 * can take longer than the 10 seconds a function gets, and each workflow step
 * gets its own time limit and retries.
 *
 * Each type has its own model and notification. Storing the record does not
 * email anyone by itself (the notifications' conditions never match); each
 * recipient in the app settings gets an explicit notification record.
 */

import { buildCartReport, cartsIsEmpty } from './carts';
import { buildCustomerReport, customersIsEmpty } from './customers';
import { buildDiscountReport, discountsIsEmpty } from './discounts';
import { buildInventoryReport, inventoryIsEmpty } from './inventory';
import { buildProductReport, productsIsEmpty } from './products';
import { buildSubscriptionReport, subscriptionsIsEmpty } from './subscriptions';
import {
  buildReport,
  isDueToday,
  isEmailAddress,
  NOTIFICATION_TEMPLATE,
  resolveSettings,
  resolveTemplate,
  resolveWindow,
} from './report';
export { checkRecipientDelivery, createRecipientNotification, resolveTemplate } from './report';
import {
  resolveCartSettings,
  resolveCustomerSettings,
  resolveDiscountSettings,
  resolveInventorySettings,
  resolveProductSettings,
  resolveSubscriptionSettings,
} from './report-settings';
import { isDashboardAdmin } from './dashboard';
import { refusalReason } from './refusals';
import { localDay, sendHourRun, sendHourStart } from './time';

/** The app's id, as it appears in dashboard addresses (`apps.report_pilot.reports`). */
const APP_ID = 'report_pilot';

export const REPORT_TYPES = [
  'sales',
  'inventory',
  'customers',
  'discounts',
  'products',
  'carts',
  'subscriptions',
] as const;
export type ReportType = (typeof REPORT_TYPES)[number];

export function isReportType(value: unknown): value is ReportType {
  return typeof value === 'string' && (REPORT_TYPES as readonly string[]).includes(value);
}

interface Resolved {
  enabled: boolean;
  period: string;
  recipients: string[];
  send_when_empty: boolean;
  timeZone: string;
  sendHour: number;
}

interface Definition {
  label: string;
  /** Model collection, as addressed from inside this app's functions. */
  collection: string;
  /** `<collection>.<notification file name>`, for extra-recipient copies. */
  template: string;
  settings: (raw: SwellSettings) => Resolved;
  build: (swell: SwellAPI, settings: any, now: Date, period: string) => Promise<Record<string, any>>;
  isEmpty: (report: any) => boolean;
  summary: (report: any) => string;
}

const DEFINITIONS: Record<ReportType, Definition> = {
  sales: {
    label: 'Sales report',
    collection: 'reports',
    template: NOTIFICATION_TEMPLATE,
    settings: resolveSettings,
    build: (swell, settings, now, period) => buildReport(swell, resolveWindow(period, now, settings.timeZone), settings),
    isEmpty: (report) => report.order_count === 0,
    summary: (report) => `${report.order_count} orders, ${report.grand_total} ${report.currency}`,
  },
  inventory: {
    label: 'Inventory report',
    collection: 'inventoryreports',
    template: 'inventoryreports.inventory-report',
    settings: resolveInventorySettings,
    build: (swell, settings, now) => buildInventoryReport(swell, settings, now),
    isEmpty: inventoryIsEmpty,
    summary: (report) =>
      `${report.out_of_stock_count} out of stock, ${report.low_stock_count} low`,
  },
  customers: {
    label: 'Customer report',
    collection: 'customerreports',
    template: 'customerreports.customer-report',
    settings: resolveCustomerSettings,
    build: (swell, settings, now, period) =>
      buildCustomerReport(swell, resolveWindow(period, now, settings.timeZone), settings),
    isEmpty: customersIsEmpty,
    summary: (report) =>
      `${report.customer_count} customers, ${report.new_customer_count} new`,
  },
  discounts: {
    label: 'Discount report',
    collection: 'discountreports',
    template: 'discountreports.discount-report',
    settings: resolveDiscountSettings,
    build: (swell, settings, now, period) =>
      buildDiscountReport(swell, resolveWindow(period, now, settings.timeZone), settings),
    isEmpty: discountsIsEmpty,
    summary: (report) =>
      `${report.discounted_order_count} discounted orders, ${report.discount_total} ${report.currency} off`,
  },
  products: {
    label: 'Product report',
    collection: 'productreports',
    template: 'productreports.product-report',
    settings: resolveProductSettings,
    build: (swell, settings, now, period) =>
      buildProductReport(swell, resolveWindow(period, now, settings.timeZone), settings),
    isEmpty: productsIsEmpty,
    summary: (report) =>
      `${report.products_sold_count} products sold` +
      (report.unsold_count === null ? '' : `, ${report.unsold_count} unsold`),
  },
  carts: {
    label: 'Abandoned cart report',
    collection: 'cartreports',
    template: 'cartreports.cart-report',
    settings: resolveCartSettings,
    build: (swell, settings, now, period) => buildCartReport(swell, resolveWindow(period, now, settings.timeZone)),
    isEmpty: cartsIsEmpty,
    summary: (report) =>
      `${report.abandoned_count} abandoned carts, ${report.recovered_count} recovered`,
  },
  subscriptions: {
    label: 'Subscription report',
    collection: 'subscriptionreports',
    template: 'subscriptionreports.subscription-report',
    settings: resolveSubscriptionSettings,
    build: (swell, settings, now, period) => buildSubscriptionReport(swell, resolveWindow(period, now, settings.timeZone)),
    isEmpty: subscriptionsIsEmpty,
    summary: (report) =>
      `${report.active_count} active, ${report.new_count} new, ${report.canceled_count} canceled`,
  },
};

export function reportLabel(type: ReportType): string {
  return DEFINITIONS[type].label;
}

export interface GenerateOptions {
  /** Override the configured period for this run. */
  period?: string;
  now?: Date;
}

/**
 * Build one report without saving or sending it (the `run-report` preview).
 * Saving and emailing happen in the `send-report` workflow.
 */
export async function generate(swell: SwellAPI, type: ReportType, options: GenerateOptions = {}) {
  const definition = DEFINITIONS[type];
  const now = options.now ?? new Date();
  const settings = definition.settings(await swell.settings());
  const period = options.period ?? settings.period;

  const report = await definition.build(swell, settings, now, period);
  return { type, preview: true, period, empty: definition.isEmpty(report), report };
}

/** The workflow that builds, saves and emails one report (`functions/send-report.ts`). */
export const SEND_WORKFLOW = 'send-report';

/** What the crons and the action pass to the `send-report` workflow. JSON only. */
export interface SendParams {
  type: ReportType;
  /** ISO time the run was asked for; the report covers the period before it. */
  now: string;
  /** Override the configured period. */
  period?: string;
  /** Save and send even when the report has nothing in it. */
  force?: boolean;
  /** What started it, for the logs. */
  source: 'schedule' | 'action' | 'route';
  /**
   * Minutes to wait before building. The scheduled run starts every type in the
   * same hour and staggers them this way, so they don't overlap.
   */
  wait_minutes?: number;
  /**
   * The dashboard's address (`https://…/admin`, or `…/admin/test`), so the email
   * can link to the saved report. Worked out by the function that starts the
   * run: a workflow can't tell the test environment from live.
   */
  dashboard?: string;
  /** Send to this one address instead of the report's recipients (a test from the action). */
  only_to?: string;
  /**
   * The notification's full name. Looked up before the run starts, because a
   * workflow isn't allowed to read `/:models` ("Workflow runtime API path is
   * not allowed").
   */
  template?: string;
}

/** Start the `send-report` workflow. Returns as soon as the run is created. */
export async function startSend(swell: SwellAPI, params: Omit<SendParams, 'template'>) {
  const template = await resolveTemplate(swell, DEFINITIONS[params.type].template);
  // Workflow params must be JSON-safe: an `undefined` value (such as a period
  // that wasn't given) is rejected with workflow_params_unserializable.
  const data = Object.fromEntries(
    Object.entries({ ...params, template }).filter(([, value]) => value !== undefined),
  );
  const run = await swell.workflows.create(SEND_WORKFLOW, data);
  console.log(`${DEFINITIONS[params.type].label}: started ${SEND_WORKFLOW} run ${run?.id} (${params.source}).`);
  return run;
}

/**
 * Workflow step 1: read the settings and build the report. Read-only, so safe
 * to retry. Returns everything the later steps need, so they don't re-read
 * settings that may have changed in between.
 */
export async function buildForSend(swell: SwellAPI, params: SendParams) {
  const definition = DEFINITIONS[params.type];
  const settings = definition.settings(await swell.settings());
  const period = params.period ?? settings.period;
  const report: Record<string, any> = await definition.build(swell, settings, new Date(params.now), period);
  // Where this type's reports are listed; the email adds the saved report's id.
  if (isDashboardAdmin(params.dashboard)) {
    report.dashboard_url = `${params.dashboard}/collections/apps.${APP_ID}.${definition.collection}`;
  }

  return {
    report,
    period,
    empty: definition.isEmpty(report),
    // A test from "Send a report now" goes to that one address only.
    recipients: isEmailAddress(params.only_to) ? [params.only_to] : settings.recipients,
    send_when_empty: settings.send_when_empty,
  };
}

/** Workflow step 2: store the report record. Throws if Swell doesn't return an id. */
export async function saveForSend(swell: SwellAPI, type: ReportType, report: Record<string, any>) {
  const created = await swell.post(`/${DEFINITIONS[type].collection}`, report);
  if (!created?.id) {
    throw new Error(
      `${DEFINITIONS[type].label} was not saved: ${created?.errors ? JSON.stringify(created.errors) : 'no id returned'}`,
    );
  }
  return created.id as string;
}

/** `<collection>.<notification>` for a type, to resolve before emailing. */
export function notificationTemplate(type: ReportType) {
  return DEFINITIONS[type].template;
}

/**
 * Whether `template` is this type's notification: its short name, or the full
 * `app_<id>.apps_<id>_<collection>.<name>` form `resolveTemplate` returns.
 */
export function isTemplateFor(type: ReportType, template: unknown): template is string {
  const short = DEFINITIONS[type].template;
  if (template === short) {
    return true;
  }
  const match = typeof template === 'string' && /^app_([0-9a-f]{24})\.apps_([0-9a-f]{24})_(.+)$/i.exec(template);
  return Boolean(match && match[1] === match[2] && match[3] === short);
}

/** The one-line summary used in log lines. */
export function reportSummary(type: ReportType, report: any) {
  return DEFINITIONS[type].summary(report);
}

/**
 * Minutes after the hour each type's report starts, as when each had its own
 * cron (:00, :05 … :30), so the reports keep their send times and don't overlap.
 */
export const SEND_OFFSET_MINUTES: Record<ReportType, number> = {
  sales: 0,
  inventory: 5,
  customers: 10,
  discounts: 15,
  products: 20,
  carts: 25,
  subscriptions: 30,
};

/**
 * Entry point for the hourly `scheduled-reports` cron: runs `runScheduled` for
 * every type with one settings read. A type that fails doesn't stop the others.
 */
export async function runAllScheduled(swell: SwellAPI, dashboard?: string, now: Date = new Date()) {
  const raw = await swell.settings();
  return Promise.all(
    REPORT_TYPES.map(async (type) => {
      try {
        return await runScheduled(swell, type, dashboard, now, raw);
      } catch (err: any) {
        console.error(`${DEFINITIONS[type].label}: scheduled run failed: ${err?.message ?? err}`);
        return { type, error: String(err?.message ?? err) };
      }
    }),
  );
}

/**
 * One type's part of the hourly run: honour the toggles, then start the
 * `send-report` workflow in the store's send hour (the "Send at" setting, 08:00
 * local by default) on a day the period is due. The two runs after it start the
 * workflow again only if no report of this type was saved since the send hour,
 * so a run that failed before saving is retried, and an hour that happens twice
 * when clocks go back sends once. When clocks go forward past the send hour, the
 * next hour that exists sends. The workflow waits for the type's minute in the
 * hour (`SEND_OFFSET_MINUTES`) before it builds.
 */
export async function runScheduled(
  swell: SwellAPI,
  type: ReportType,
  dashboard?: string,
  now: Date = new Date(),
  raw?: SwellSettings,
) {
  const definition = DEFINITIONS[type];
  const settings = definition.settings(raw ?? (await swell.settings()));

  // Every other hour of the day returns without a log line, to keep the hourly
  // runs quiet.
  const sendRun = sendHourRun(now, settings.timeZone, settings.sendHour);

  if (!settings.enabled) {
    // Logged once a day, by the send hour's own run.
    if (sendRun === 0) console.log(`${definition.label} skipped: turned off in app settings.`);
    return { type, skipped: 'disabled' };
  }

  if (sendRun === null) {
    return { type, skipped: 'not_send_hour', timezone: settings.timeZone };
  }

  if (!isDueToday(settings.period, now, settings.timeZone)) {
    // Logged once a day, by the send hour's own run.
    if (sendRun === 0) console.log(`${definition.label} skipped: ${settings.period} report is not due today.`);
    return { type, skipped: 'not_due', period: settings.period };
  }

  // Also quiet: the usual case for the two hours after a send.
  if (sendRun > 0 && (await savedSinceSendHour(swell, type, settings, now))) {
    return { type, skipped: 'already_saved', period: settings.period };
  }

  const run = await startSend(swell, {
    type,
    now: now.toISOString(),
    source: 'schedule',
    dashboard,
    wait_minutes: SEND_OFFSET_MINUTES[type] || undefined,
  });
  return { type, started: run?.id };
}

/**
 * Whether a report of this type was saved since today's send hour. Each type
 * is due at most once a day, so that report is the one for today's period (or
 * one sent by "Send a report now" since then). A refused lookup counts as
 * saved: skipping a retry is safer than emailing a report twice.
 */
async function savedSinceSendHour(swell: SwellAPI, type: ReportType, settings: Resolved, now: Date) {
  const since = sendHourStart(localDay(now, settings.timeZone), settings.timeZone, settings.sendHour);
  const response = await swell.get(`/${DEFINITIONS[type].collection}`, {
    where: { date_created: { $gte: since.toISOString() } },
    fields: 'id',
    limit: 1,
  });
  if (refusalReason(response)) {
    console.error(`${DEFINITIONS[type].label}: retry skipped, the check for a saved report was refused: ${refusalReason(response)}`);
    return true;
  }
  return Boolean(response?.results?.length);
}

/** Recipients a type's report goes to, for the action's reply. */
export async function recipientsFor(swell: SwellAPI, type: ReportType) {
  return DEFINITIONS[type].settings(await swell.settings()).recipients;
}

/** Whether a type's own toggle (and the master switch) is on. */
export async function isEnabled(swell: SwellAPI, type: ReportType) {
  return DEFINITIONS[type].settings(await swell.settings()).enabled;
}
