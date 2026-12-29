import { Resend } from "resend";

const getResend = () => {
  const apiKey = process.env.RESEND_API_KEY;

  if (!apiKey) {
    throw new Error("Resend configuration is missing. Please set RESEND_API_KEY.");
  }

  return new Resend(apiKey);
};

const getFromAddress = () => {
  return "OchoApp <contact@ochokom.com>";
};

export async function sendDataExportEmail({
  to,
  username,
  displayName,
  exportData,
}: {
  to: string;
  username: string;
  displayName: string;
  exportData: unknown;
}) {
  const resend = getResend();
  const from = getFromAddress();
  const jsonContent = JSON.stringify(exportData, null, 2);

  const html = `
<!DOCTYPE html>
<html lang="fr">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Export de vos données OchoApp</title>
</head>
<body style="margin:0;padding:0;background-color:#f4f4f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#18181b;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="padding:32px 16px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:560px;background-color:#ffffff;border-radius:16px;overflow:hidden;border:1px solid #e4e4e7;">
          <tr>
            <td style="background:linear-gradient(135deg,#2563eb,#1d4ed8);padding:28px 32px;text-align:center;">
              <h1 style="margin:0;color:#ffffff;font-size:22px;font-weight:700;letter-spacing:-0.3px;">OchoApp</h1>
              <p style="margin:6px 0 0;color:#dbeafe;font-size:13px;">Exportation de vos données personnelles</p>
            </td>
          </tr>
          <tr>
            <td style="padding:28px 32px;">
              <p style="margin:0 0 16px;font-size:15px;line-height:1.6;">
                Bonjour <strong>${displayName || username}</strong>,
              </p>
              <p style="margin:0 0 16px;font-size:15px;line-height:1.6;color:#3f3f46;">
                Conformément à votre demande depuis les paramètres de votre compte <strong>@${username}</strong>, vous trouverez ci-joint l'archive complète de vos données au format JSON.
              </p>
              <div style="background-color:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;padding:14px 16px;margin:20px 0;">
                <p style="margin:0;font-size:13px;color:#475569;line-height:1.5;">
                  <strong>Contenu de l'archive :</strong> profil, publications, commentaires, mentions j'aime, favoris, abonnés et abonnements.
                </p>
              </div>
              <p style="margin:0;font-size:13px;color:#71717a;line-height:1.5;">
                Si vous n'êtes pas à l'origine de cette demande, veuillez sécuriser votre compte immédiatement.
              </p>
            </td>
          </tr>
          <tr>
            <td style="background-color:#fafafa;padding:18px 32px;border-top:1px solid #e4e4e7;text-align:center;">
              <p style="margin:0;font-size:12px;color:#71717a;">
                © ${new Date().getFullYear()} OchoApp — <a href="mailto:contact@ochokom.com" style="color:#2563eb;text-decoration:none;">contact@ochokom.com</a>
              </p>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;

  const { error } = await resend.emails.send({
    from,
    to,
    subject: "Export de vos données OchoApp",
    text: `Bonjour ${displayName || username},\n\nVous trouverez ci-joint l'exportation de vos données OchoApp au format JSON.\n\nCordialement,\nL'équipe OchoApp (contact@ochokom.com)`,
    html,
    attachments: [
      {
        filename: `ochoapp-export-${username}.json`,
        content: Buffer.from(jsonContent),
        contentType: "application/json",
      },
    ],
  });

  if (error) {
    throw new Error(`Resend failed to send the data export email: ${error.message}`);
  }
}
