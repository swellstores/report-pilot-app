import { dashboardAdmin } from './lib/dashboard';
import { runAllScheduled } from './lib/runner';

export const config: SwellConfig = {
  description: 'Email each report that is due, on its schedule',
  // Runs hourly; a report sends only in the hour set in "Send at" (app "Time
  // zone"), or one of the two retry hours after it, on a day its own period is
  // due, so changing the settings takes effect without redeploying. Each report
  // then waits for its own minute in the hour (:00 for sales, :05 for inventory
  // and so on), as when each had a cron of its own.
  cron: {
    schedule: '0 * * * *',
    // Not while every report is off: the master switch, or each report's own
    // toggle. Sales is on unless turned off, as in resolveSettings.
    conditions: {
      $settings: { 'report-config': { enabled: { $ne: false } } },
      $or: [
        { $settings: { 'report-config': { sales_enabled: { $ne: false } } } },
        { $settings: { 'report-config': { inventory_enabled: true } } },
        { $settings: { 'report-config': { customers_enabled: true } } },
        { $settings: { 'report-config': { discounts_enabled: true } } },
        { $settings: { 'report-config': { products_enabled: true } } },
        { $settings: { 'report-config': { carts_enabled: true } } },
        { $settings: { 'report-config': { subscriptions_enabled: true } } },
      ],
    },
  },
  timeout: 10000,
};

export default async function (req: SwellRequest) {
  return runAllScheduled(req.swell, dashboardAdmin(req).admin ?? undefined);
}
