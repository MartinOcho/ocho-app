import { Resend } from "resend";

const CONTACT_EMAILS = [
  "contact@ochokom.com",
  "martin@ochokom.com",
];

const getResend = () => {
  const apiKey = process.env.RESEND_API_KEY;

  if (!apiKey) {
    throw new Error("Resend configuration is missing. Please set RESEND_API_KEY.");
  }

  return new Resend(apiKey);
};

const getFromAddress = () => {
  return process.env.EMAIL_FROM || "OchoApp <contact@ochokom.com>";
};

export async function sendAccountDeletionRequestEmails({
  email,
  details,
  scheduledDeletionAt,
}: {
  email: string;
  details: string;
  scheduledDeletionAt: Date;
}) {
  const resend = getResend();
  const from = getFromAddress();

  const internalSubject = "Nouvelle demande de suppression de compte";
  const internalText = `Une nouvelle demande de suppression de compte a été reçue.

Email du demandeur: ${email}
Date de suppression planifiée: ${scheduledDeletionAt.toISOString()}

Détails:
${details || "Aucun détail fourni."}`;

  const confirmationSubject = "Confirmation de réception de votre demande de suppression";
  const confirmationText = `Bonjour,

Nous avons bien reçu votre demande de suppression de compte.
Votre compte sera supprimé dans 7 jours, le ${scheduledDeletionAt.toLocaleString()}.

Si vous souhaitez annuler cette demande, veuillez répondre à cet e-mail ou contacter notre support.

Cordialement,
OchoApp`;

  const { error: internalEmailError } = await resend.emails.send({
    from,
    to: CONTACT_EMAILS,
    subject: internalSubject,
    text: internalText,
  });

  if (internalEmailError) {
    throw new Error(
      `Resend failed to send the account deletion notification: ${internalEmailError.message}`,
    );
  }

  const { error: confirmationEmailError } = await resend.emails.send({
    from,
    to: email,
    subject: confirmationSubject,
    text: confirmationText,
  });

  if (confirmationEmailError) {
    throw new Error(
      `Resend failed to send the account deletion confirmation: ${confirmationEmailError.message}`,
    );
  }
}
