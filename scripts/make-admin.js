// Usage: npm run make-admin -- someone@email.com
// Promotes an EXISTING user (sign up normally first) to the admin role.
import { MongoClient } from "mongodb";
import "dotenv/config";

const email = process.argv[2]?.trim().toLowerCase();

if (!email) {
  console.log("Usage: npm run make-admin -- someone@email.com");
  process.exit(1);
}

if (!process.env.MONGODB_URI) {
  console.log("MONGODB_URI is missing in .env");
  process.exit(1);
}

const client = new MongoClient(process.env.MONGODB_URI);

try {
  await client.connect();
  const users = client.db(process.env.DB_NAME || "pizzahub").collection("users");

  const result = await users.updateOne(
    { email },
    { $set: { role: "admin", isBlocked: false, updatedAt: new Date() } }
  );

  if (result.matchedCount === 0) {
    console.log(`No user found with email "${email}". Sign up first, then run this again.`);
    process.exitCode = 1;
  } else {
    // Remove old sessions so the next login gets a fresh session with the admin role
    const user = await users.findOne({ email });
    await client
      .db(process.env.DB_NAME || "pizzahub")
      .collection("session")
      .deleteMany({ userId: { $in: [user._id, String(user._id)] } });
    console.log(`✅ ${email} is now an admin. Please sign in again.`);
  }
} catch (error) {
  console.error("Failed to make admin:", error.message);
  process.exitCode = 1;
} finally {
  await client.close();
}
