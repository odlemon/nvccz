import "dotenv/config";
import { mkdirSync, writeFileSync } from "fs";
import path from "path";

const { EmailNotificationService } = require("../src/services/EmailNotificationService");
const { emailTransport } = require("../src/config/email.config");

async function main() {
  const data = { guestName: "Nyasha Karata", guestSalutation: "Mr",
    guestEmail: "nyashakarata1@gmail.com", eventTitle: "ZB" };
  let html = EmailNotificationService.getEventAnnouncementTemplate(data);
  for (const attachment of EmailNotificationService.getEventSaveDateAttachments()) {
    html = html.split(`cid:${attachment.cid}`).join(`data:${attachment.contentType};base64,${attachment.content.toString("base64")}`);
  }
  const outputDir = path.resolve(process.cwd(), "../nvccz-new/.acc-dumps");
  mkdirSync(outputDir, { recursive: true });
  writeFileSync(path.join(outputDir, "save-date-heading-fixed.html"), html);
  console.log("Local announcement preview generated.");
  if (process.argv.includes("--export")) {
    writeFileSync(path.join(outputDir, "zepto-test-message.json"), JSON.stringify({
      html: EmailNotificationService.getEventAnnouncementTemplate(data),
      attachments: EmailNotificationService.getEventSaveDateAttachments().map((a: any) => ({
        ...a, content: a.content.toString("base64"), encoding: "base64",
      })),
    }));
  }
  if (process.argv.includes("--send")) {
    await EmailNotificationService.sendEventAnnouncementEmail(data);
    console.log(`ZeptoMail accepted the announcement for ${data.guestEmail}.`);
  }
}
main().catch((error) => { console.error(error.message); process.exitCode = 1; })
  .finally(() => { emailTransport.close(); process.exit(process.exitCode || 0); });
