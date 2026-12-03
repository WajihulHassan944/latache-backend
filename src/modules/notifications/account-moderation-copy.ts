/**
 * English body for account suspended / closed / reactivated notifications
 * (in-app, push and email). Always says why and what the person can do next;
 * translated versions live in NotificationTemplateService (account_*), which
 * fill in the same {reason}.
 */
export function accountModerationBody(action: 'suspend' | 'ban' | 'reactivate', reason?: string | null): string {
  const why = reason?.trim() || '-';
  if (action === 'reactivate') {
    return 'Your Latache account is active again. You can sign in and use it as usual.';
  }
  if (action === 'suspend') {
    return `Your Latache account has been temporarily suspended. Reason: ${why}. While it is suspended you can't book or accept jobs. To ask us to review this, sign in and submit an appeal, or contact our support team from the Contact page.`;
  }
  return `Your Latache account has been closed by our team. Reason: ${why}. If you think this is a mistake, contact our support team from the Contact page with your account email and we will review it.`;
}
