import "dotenv/config";
import { assertEmailConfiguration, emailConfig, emailTransport, getFromAddress, verifyEmailConnection } from "../src/config/email.config";
import { EmailNotificationService } from "../src/services/EmailNotificationService";

async function main() {
  if (emailConfig.provider !== "brevo") {
    throw new Error("Set MAIL_PROVIDER=brevo in the local backend .env before running this check");
  }
  const from = getFromAddress("events");
  console.log(`Provider: Brevo | SMTP: ${emailConfig.smtp.host}:${emailConfig.smtp.port}`);
  console.log(`Sender: ${from.name} <${from.address}>`);
  assertEmailConfiguration();
  if (!await verifyEmailConnection()) throw new Error("Brevo SMTP authentication failed. Check the login and SMTP key.");
  console.log("Brevo SMTP connection and authentication succeeded.");

  if (!process.argv.includes("--send")) {
    console.log("Connection check complete. Add --send --to <email> to send one test announcement.");
    return;
  }
  const toIndex = process.argv.indexOf("--to");
  const recipient = toIndex >= 0 ? process.argv[toIndex + 1] : "";
  if (!recipient || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipient)) {
    throw new Error("Provide a test recipient with --send --to <email>");
  }
  await EmailNotificationService.sendEventAnnouncementEmail({
    guestName: "Nyasha Karata",
    guestSalutation: "Mr",
    guestEmail: recipient,
    eventTitle: "ZB — local Brevo test",
  });
  console.log(`Brevo accepted the test announcement for ${recipient}. Check its inbox and spam folder.`);
}

main().catch((error) => {
  console.error(error?.message || "Brevo check failed");
  process.exitCode = 1;
}).finally(() => emailTransport.close());
