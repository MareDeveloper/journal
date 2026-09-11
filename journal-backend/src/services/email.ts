/**
 * Email Service
 * Sends email notifications using Nodemailer via SMTP
 */

import nodemailer from 'nodemailer';

interface EmailConfig {
  host: string;
  port: number;
  secure: boolean;
  user: string;
  pass: string;
  fromName: string;
  fromEmail: string;
}

/**
 * Get email configuration from environment variables
 */
function getEmailConfig(): EmailConfig | null {
  const host = process.env.SMTP_HOST;
  const port = process.env.SMTP_PORT ? parseInt(process.env.SMTP_PORT, 10) : 587;
  const secure = process.env.SMTP_SECURE === 'true';
  const user = process.env.SMTP_USER;
  const pass = process.env.SMTP_PASS;
  const fromName = process.env.SMTP_FROM_NAME || 'AI Trade Monitor';
  const fromEmail = process.env.SMTP_FROM_EMAIL || user;

  if (!host || !user || !pass) {
    return null;
  }

  return { host, port, secure, user, pass, fromName, fromEmail };
}

/**
 * Create a reusable transporter
 */
let transporterInstance: nodemailer.Transporter | null = null;

function getTransporter(): nodemailer.Transporter | null {
  const config = getEmailConfig();
  if (!config) return null;

  if (!transporterInstance) {
    transporterInstance = nodemailer.createTransport({
      host: config.host,
      port: config.port,
      secure: config.secure,
      auth: {
        user: config.user,
        pass: config.pass,
      },
    });
  }

  return transporterInstance;
}

/**
 * Build a styled HTML email for trade alerts
 */
function buildTradeAlertHtml(alert: {
  pair: string;
  direction: string;
  entryZone: string;
  stopLoss: string;
  takeProfit: string;
  confidence: number;
  reasoning: string;
  type: string;
  timeframe: string;
  createdAt: string;
}): string {
  const isBuy = alert.direction === 'BUY';
  const directionColor = isBuy ? '#22c55e' : '#ef4444';
  const directionIcon = isBuy ? '📈' : '📉';
  const confidenceColor = alert.confidence >= 70 ? '#22c55e' : alert.confidence >= 50 ? '#f59e0b' : '#ef4444';

  return `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <style>
    body {
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif;
      background-color: #0f172a;
      margin: 0;
      padding: 0;
    }
    .container {
      max-width: 600px;
      margin: 0 auto;
      padding: 24px;
      background-color: #1e293b;
      border-radius: 16px;
      border: 1px solid #334155;
    }
    .header {
      text-align: center;
      padding-bottom: 20px;
      border-bottom: 1px solid #334155;
      margin-bottom: 20px;
    }
    .header h1 {
      font-size: 28px;
      font-weight: 700;
      margin: 0;
      color: #f1f5f9;
    }
    .header p {
      color: #94a3b8;
      margin: 8px 0 0 0;
      font-size: 14px;
    }
    .badge {
      display: inline-block;
      padding: 8px 20px;
      border-radius: 8px;
      font-weight: 700;
      font-size: 18px;
      color: white;
      background-color: ${directionColor};
      margin: 16px 0;
    }
    .pair-name {
      font-size: 32px;
      font-weight: 700;
      color: #f1f5f9;
      text-align: center;
      margin: 8px 0;
    }
    .details-grid {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 12px;
      margin: 20px 0;
    }
    .detail-card {
      background: #0f172a;
      border-radius: 10px;
      padding: 14px;
      border: 1px solid #334155;
    }
    .detail-label {
      font-size: 12px;
      color: #64748b;
      text-transform: uppercase;
      letter-spacing: 0.5px;
      font-weight: 600;
      margin-bottom: 4px;
    }
    .detail-value {
      font-size: 16px;
      font-weight: 600;
      color: #e2e8f0;
      font-family: 'Courier New', monospace;
    }
    .full-width {
      grid-column: 1 / -1;
    }
    .reasoning-box {
      background: #0f172a;
      border-radius: 10px;
      padding: 16px;
      margin: 16px 0;
      border: 1px solid #334155;
      border-left: 4px solid ${directionColor};
    }
    .reasoning-box h3 {
      margin: 0 0 8px 0;
      font-size: 14px;
      color: #94a3b8;
      text-transform: uppercase;
      letter-spacing: 0.5px;
    }
    .reasoning-box p {
      margin: 0;
      color: #e2e8f0;
      font-size: 14px;
      line-height: 1.6;
    }
    .confidence-bar {
      height: 8px;
      background: #0f172a;
      border-radius: 4px;
      margin: 8px 0;
      overflow: hidden;
    }
    .confidence-fill {
      height: 100%;
      background: ${confidenceColor};
      border-radius: 4px;
      width: ${alert.confidence}%;
      transition: width 0.3s ease;
    }
    .footer {
      text-align: center;
      margin-top: 24px;
      padding-top: 16px;
      border-top: 1px solid #334155;
    }
    .footer p {
      color: #64748b;
      font-size: 12px;
      margin: 4px 0;
    }
    .cta-button {
      display: inline-block;
      padding: 12px 32px;
      background: linear-gradient(135deg, #3b82f6, #8b5cf6);
      color: white;
      text-decoration: none;
      border-radius: 8px;
      font-weight: 600;
      font-size: 14px;
      margin: 16px 0;
    }
    @media only screen and (max-width: 480px) {
      .container { padding: 16px; }
      .details-grid { grid-template-columns: 1fr; }
      .pair-name { font-size: 24px; }
    }
  </style>
</head>
<body>
  <div class="container">
    <div class="header">
      <h1>🤖 Trade Alert</h1>
      <p>AI Monitor je pronašao potencijalni trejd setup</p>
    </div>

    <div style="text-align: center;">
      <div class="pair-name">${alert.pair}</div>
      <div class="badge">${directionIcon} ${alert.direction}</div>
    </div>

    <div class="details-grid">
      <div class="detail-card">
        <div class="detail-label">Tip</div>
        <div class="detail-value">${alert.type}</div>
      </div>
      <div class="detail-card">
        <div class="detail-label">Timeframe</div>
        <div class="detail-value">${alert.timeframe}</div>
      </div>
      <div class="detail-card">
        <div class="detail-label">Entry Zone</div>
        <div class="detail-value">${alert.entryZone || 'N/A'}</div>
      </div>
      <div class="detail-card">
        <div class="detail-label">Vreme detekcije</div>
        <div class="detail-value">${new Date(alert.createdAt).toLocaleString('sr-RS', { timeZone: 'Europe/Belgrade' })}</div>
      </div>
    </div>

    <div class="details-grid">
      <div class="detail-card">
        <div class="detail-label">Stop Loss</div>
        <div class="detail-value" style="color: #ef4444;">${alert.stopLoss || 'N/A'}</div>
      </div>
      <div class="detail-card">
        <div class="detail-label">Take Profit</div>
        <div class="detail-value" style="color: #22c55e;">${alert.takeProfit || 'N/A'}</div>
      </div>
      <div class="detail-card full-width">
        <div class="detail-label">Confidence</div>
        <div class="confidence-bar">
          <div class="confidence-fill" style="width: ${alert.confidence}%;"></div>
        </div>
        <div style="text-align: right; font-size: 14px; font-weight: 600; color: ${confidenceColor};">${alert.confidence}%</div>
      </div>
    </div>

    ${alert.reasoning ? `
    <div class="reasoning-box">
      <h3>💡 Reasoning</h3>
      <p>${alert.reasoning}</p>
    </div>
    ` : ''}

    <div style="text-align: center;">
      <a href="${process.env.APP_URL}" class="cta-button">
        🚀 Open Trading Journal
      </a>
    </div>

    <div class="footer">
      <p>Ova poruka je automatski generisana od strane AI Trade Monitor sistema.</p>
      <p>Da biste isključili email notifikacije, promenite podešavanja u aplikaciji.</p>
    </div>
  </div>
</body>
</html>`;
}

/**
 * Build a plain text fallback for email
 */
function buildTradeAlertText(alert: {
  pair: string;
  direction: string;
  entryZone: string;
  stopLoss: string;
  takeProfit: string;
  confidence: number;
  reasoning: string;
  type: string;
  timeframe: string;
  createdAt: string;
}): string {
  return `
🤖 AI TRADE ALERT - ${alert.pair}

📊 ${alert.direction} signal detected on ${alert.timeframe} timeframe

Entry Zone: ${alert.entryZone || 'N/A'}
Stop Loss: ${alert.stopLoss || 'N/A'}
Take Profit: ${alert.takeProfit || 'N/A'}
Confidence: ${alert.confidence}%
Type: ${alert.type}

${alert.reasoning ? `Reasoning:\n${alert.reasoning}\n` : ''}

Detected at: ${new Date(alert.createdAt).toLocaleString('sr-RS', { timeZone: 'Europe/Belgrade' })}

Open app: ${process.env.APP_URL}
  `.trim();
}

/**
 * Send a trade alert email notification
 */
export async function sendTradeAlertEmail(
  toEmail: string,
  alert: {
    pair: string;
    direction: string;
    entryZone: string;
    stopLoss: string;
    takeProfit: string;
    confidence: number;
    reasoning: string;
    type: string;
    timeframe: string;
    createdAt: string;
    suggestedSize?: number;
    riskAmount?: number;
    accountBalance?: number;
    riskPercent?: number;
  }
): Promise<{ success: boolean; message: string }> {
  try {
    const transporter = getTransporter();

    if (!transporter) {
      return {
        success: false,
        message: 'Email not configured. Set SMTP_HOST, SMTP_USER, SMTP_PASS in .env',
      };
    }

    const config = getEmailConfig()!;

    const info = await transporter.sendMail({
      from: `"${config.fromName}" <${config.fromEmail}>`,
      to: toEmail,
      subject: `🤖 AI Trade Alert: ${alert.direction} ${alert.pair} (${alert.timeframe})`,
      text: buildTradeAlertText(alert),
      html: buildTradeAlertHtml(alert),
    });

    return {
      success: true,
      message: `Email sent to ${toEmail} (messageId: ${info.messageId})`,
    };
  } catch (error: any) {
    return {
      success: false,
      message: `Failed to send email: ${error.message}`,
    };
  }
}

/**
 * Send a welcome email right after a user registers.
 */
export async function sendWelcomeEmail(
  toEmail: string,
  username?: string
): Promise<{ success: boolean; message: string }> {
  try {
    const transporter = getTransporter();
    if (!transporter) {
      return { success: false, message: 'Email not configured. Set SMTP_HOST, SMTP_USER, SMTP_PASS in .env' };
    }

    const config = getEmailConfig()!;
    const name = username || 'there';
    const appUrl = (process.env.APP_URL || '').replace(/\/+$/, '');
    const loginUrl = appUrl ? `${appUrl}/login` : '';

    const html = `
<div style="font-family:Arial,Helvetica,sans-serif;max-width:560px;margin:0 auto;color:#1f2937">
  <h2 style="margin:0 0 12px">Welcome, ${name}! 🎉</h2>
  <p>Thanks for joining <strong>${config.fromName}</strong> — your trading journal and AI trade assistant.</p>
  <p><strong>One more step:</strong> confirm your email address so we know it's really you (we sent a separate confirmation email with the link).</p>
  <p>Once confirmed you can log in and start journaling your trades, reviewing them with AI, and tracking your discipline.</p>
  ${loginUrl ? `<p style="margin:24px 0"><a href="${loginUrl}" style="background:#2563eb;color:#fff;padding:10px 18px;border-radius:6px;text-decoration:none">Go to login</a></p>` : ''}
  <p style="color:#6b7280;font-size:12px">If you didn't create this account, you can safely ignore this email.</p>
</div>`.trim();

    const text =
      `Welcome, ${name}!\n\n` +
      `Thanks for joining ${config.fromName}.\n\n` +
      `One more step: confirm your email address (we sent a separate confirmation email with the link).\n\n` +
      (loginUrl ? `Login: ${loginUrl}\n\n` : '') +
      `If you didn't create this account, you can safely ignore this email.`;

    const info = await transporter.sendMail({
      from: `"${config.fromName}" <${config.fromEmail}>`,
      to: toEmail,
      subject: '🎉 Welcome to your Trading Journal',
      text,
      html,
    });

    return { success: true, message: `Welcome email sent to ${toEmail} (messageId: ${info.messageId})` };
  } catch (error: any) {
    return { success: false, message: `Failed to send welcome email: ${error.message}` };
  }
}

/**
 * Verify SMTP connection
 */
export async function verifyEmailConfig(): Promise<{ valid: boolean; message: string }> {
  const config = getEmailConfig();
  if (!config) {
    return { valid: false, message: 'SMTP not configured. Set SMTP_HOST, SMTP_USER, SMTP_PASS in .env' };
  }

  try {
    const transporter = getTransporter();
    if (!transporter) {
      return { valid: false, message: 'Could not create transporter' };
    }

    await transporter.verify();
    return { valid: true, message: 'SMTP configuration is valid' };
  } catch (error: any) {
    return { valid: false, message: `SMTP verification failed: ${error.message}` };
  }
}
