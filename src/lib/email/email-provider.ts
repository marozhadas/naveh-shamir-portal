export type SendAdminNotificationEmailParams = {
  toEmail: string;
  businessName: string;
  categoryLabel: string;
  contactName: string;
  createdAt: string;
  adminUrl: string;
};

export type SendTransactionalEmailParams = { toEmail: string; subject: string; text: string };

export type SendEmailResult = { status: "sent" | "failed" | "skipped"; error?: string };

/** Swappable email transport — the registration flow depends only on this interface, never on a concrete provider. */
export type EmailProviderAdapter = {
  sendAdminNotificationEmail(params: SendAdminNotificationEmailParams): Promise<SendEmailResult>;
  /** A plain-text email to ONE customer (billing notices). "sent" only when a provider confirmed it; "skipped" when no transport is connected. */
  sendTransactionalEmail(params: SendTransactionalEmailParams): Promise<SendEmailResult>;
};
