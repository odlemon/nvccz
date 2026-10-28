require('dotenv').config();
const fs = require('fs');
const mysql = require('mysql2/promise');

(async () => {
  const url = new URL(process.env.DATABASE_URL);
  url.searchParams.set('multipleStatements', 'true');
  const connection = await mysql.createConnection(url.toString());
  await connection.query(fs.readFileSync('scripts/sql/add_event_invitation_tracking.sql', 'utf8'));
  await connection.query(fs.readFileSync('scripts/sql/add_event_announcement_registration.sql', 'utf8'));
  const [rows] = await connection.query(
    "SELECT COLUMN_NAME FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='event_guests' AND COLUMN_NAME IN ('salutation','invitationSentAt','deliveryStatus','deliveryError','openedAt','lastOpenedAt','openCount','clickedAt','lastClickedAt','clickCount','announcementSentAt','announcementDeliveryStatus','announcementDeliveryError','anniversaryVideoUrl','videoConsentAt') ORDER BY COLUMN_NAME"
  );
  console.log(rows.map((row) => row.COLUMN_NAME).join('\n'));
  await connection.end();
})().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
