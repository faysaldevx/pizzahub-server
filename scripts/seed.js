// Usage: npm run seed -- <vendorUserId | vendorEmail>
// Adds ~12 approved sample menu items for a demo vendor so the site is never empty.
// It NEVER deletes anything, and running it twice does not create duplicates.
import { MongoClient, ObjectId } from "mongodb";
import "dotenv/config";

const vendorArg = process.argv[2]?.trim();
if (!vendorArg) {
  console.log("Usage: npm run seed -- <vendorUserId | vendorEmail>");
  process.exit(1);
}

const img = (id) => `https://images.unsplash.com/photo-${id}?w=1000&q=80&auto=format&fit=crop`;

const sampleItems = [
  {
    itemName: "Classic Pepperoni Pizza",
    category: "Classic Pizzas",
    description: "Crispy stone-baked crust, rich tomato sauce, melted mozzarella and plenty of spicy pepperoni slices.",
    price: 12.99,
    location: "Dhanmondi",
    images: [img("1534308983496-4fabb1a015ee"), img("1628840042765-356cda07504e")],
  },
  {
    itemName: "Margherita Napoletana",
    category: "Classic Pizzas",
    description: "The timeless classic: San Marzano tomato sauce, fresh mozzarella, basil leaves and a drizzle of olive oil.",
    price: 10.49,
    location: "Gulshan",
    images: [img("1574071318508-1cdbab80d002"), img("1541745537411-b8046dc6d66c")],
  },
  {
    itemName: "Garden Veggie Supreme",
    category: "Vegetarian Pizzas",
    description: "Bell peppers, olives, mushrooms, red onion and sweet corn on a herby tomato base with mozzarella.",
    price: 11.49,
    location: "Banani",
    images: [img("1595854341625-f33ee10dbf94"), img("1590947132387-155cc02f3212")],
  },
  {
    itemName: "Spinach & Ricotta White Pizza",
    category: "Vegetarian Pizzas",
    description: "Garlic cream base topped with fresh spinach, creamy ricotta, mozzarella and a hint of nutmeg.",
    price: 12.25,
    location: "Uttara",
    images: [img("1593560708920-61dd98c46a4e"), img("1585238342024-78d387f4a707")],
  },
  {
    itemName: "Ultimate Meat Feast",
    category: "Meat Lovers",
    description: "Loaded with beef sausage, smoked chicken, pepperoni and ground beef on a smoky BBQ-tomato sauce.",
    price: 15.99,
    location: "Dhanmondi",
    images: [img("1594007654729-407eedc4be65"), img("1506354666786-959d6d497f1a")],
  },
  {
    itemName: "BBQ Chicken Overload",
    category: "Meat Lovers",
    description: "Tender BBQ chicken chunks, caramelised onions, jalapeños and cheddar-mozzarella blend.",
    price: 14.5,
    location: "Mirpur",
    images: [img("1604382354936-07c5d9983bd3")],
  },
  {
    itemName: "Truffle Mushroom Gourmet",
    category: "Specialty / Gourmet Pizzas",
    description: "Wild mushrooms, truffle oil, fresh arugula and shaved parmesan on a thin, airy sourdough crust.",
    price: 18.99,
    location: "Gulshan",
    images: [img("1565299624946-b28f40a0ae38"), img("1513104890138-7c749659a591")],
  },
  {
    itemName: "Four Cheese Fusion",
    category: "Specialty / Gourmet Pizzas",
    description: "Mozzarella, gorgonzola, parmesan and smoked gouda finished with a drizzle of wildflower honey.",
    price: 16.75,
    location: "Banani",
    images: [img("1620374645498-af6bd681a0bd"), img("1600028068383-ea11a7a101f3"), img("1588315029754-2dd089d39a1a")],
  },
  {
    itemName: "Crispy Buffalo Wings",
    category: "Sides & Appetizers",
    description: "Eight crispy chicken wings tossed in tangy buffalo sauce, served with a cool ranch dip.",
    price: 7.99,
    location: "Uttara",
    images: [img("1608039755401-742074f0548d"), img("1599487488170-d11ec9c172f0")],
  },
  {
    itemName: "Golden Fries Basket",
    category: "Sides & Appetizers",
    description: "Double-fried golden potato fries with sea salt, served with garlic mayo and spicy ketchup.",
    price: 4.49,
    location: "Mirpur",
    images: [img("1630384060421-cb20d0e0649d"), img("1513456852971-30c0b8199d4d")],
  },
  {
    itemName: "Strawberry Cream Cake Slice",
    category: "Beverages & Desserts",
    description: "Soft vanilla sponge layered with fresh cream and strawberries — the perfect sweet ending.",
    price: 5.25,
    location: "Dhanmondi",
    images: [img("1565958011703-44f9829ba187"), img("1551024601-bec78aea704b")],
  },
  {
    itemName: "Fresh Lime Mojito Cooler",
    category: "Beverages & Desserts",
    description: "Ice-cold mint and lime cooler (non-alcoholic), lightly sweetened and served in a tall glass.",
    price: 3.75,
    location: "Gulshan",
    images: [img("1544145945-f90425340c7e")],
  },
];

if (!process.env.MONGODB_URI) {
  console.log("MONGODB_URI is missing in .env");
  process.exit(1);
}

const client = new MongoClient(process.env.MONGODB_URI);

try {
  await client.connect();
  const db = client.db(process.env.DB_NAME || "pizzahub");
  const users = db.collection("users");
  const menuItems = db.collection("menuItems");

  const vendor = ObjectId.isValid(vendorArg)
    ? await users.findOne({ _id: new ObjectId(vendorArg) })
    : await users.findOne({ email: vendorArg.toLowerCase() });

  if (!vendor) {
    console.log("Vendor not found. Sign up a vendor account first and pass its id or email.");
    process.exitCode = 1;
  } else {
    if (vendor.role !== "vendor") {
      console.log(`⚠️  ${vendor.email} has role "${vendor.role}". Items will still be attached to this user.`);
    }

    let inserted = 0;
    for (const [index, item] of sampleItems.entries()) {
      const exists = await menuItems.findOne({ vendorId: vendor._id, itemName: item.itemName });
      if (exists) continue;

      // Spread createdAt a little so "newest" sorting looks natural
      const createdAt = new Date(Date.now() - index * 60 * 60 * 1000);
      await menuItems.insertOne({
        ...item,
        vendorId: vendor._id,
        vendor: { name: vendor.name, businessName: vendor.businessName || "", image: vendor.image || "" },
        status: "approved",
        isAvailable: true,
        createdAt,
        updatedAt: createdAt,
      });
      inserted++;
    }
    console.log(`✅ Seed complete: ${inserted} new item(s) added for ${vendor.email}.`);
  }
} catch (error) {
  console.error("Seed failed:", error.message);
  process.exitCode = 1;
} finally {
  await client.close();
}
