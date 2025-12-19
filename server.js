// server.js
import express from "express";
import http from "http";
import { WebSocketServer } from "ws";
import mongoose from "mongoose";
import dotenv from "dotenv";
import cors from "cors";
import { exec } from "child_process";

dotenv.config();

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static("public"));

const server = http.createServer(app);
const wss = new WebSocketServer({ server });

// ===== Mongo =====
try {
  const mongoUri = process.env.MONGODB_URI;
  if (!mongoUri) {
    throw new Error("MONGODB_URI không được định nghĩa trong .env");
  }
  
  console.log("🔄 Đang kết nối MongoDB...");
  await mongoose.connect(mongoUri, {
    serverSelectionTimeoutMS: 10000, // 10 seconds
    socketTimeoutMS: 45000,
  });
  console.log("✅ MongoDB connected");
} catch (error) {
  console.error("❌ MongoDB connection error:", error.message);
  console.error("\n💡 Hướng dẫn sửa connection string:");
  console.error("   - MongoDB Atlas: mongodb+srv://username:password@cluster.mongodb.net/database?retryWrites=true&w=majority");
  console.error("   - MongoDB Local: mongodb://127.0.0.1:27017/securechat");
  console.error("\n🔍 Kiểm tra:");
  console.error("   1. Connection string trong .env có đúng không?");
  console.error("   2. Password có đúng không?");
  console.error("   3. IP đã được whitelist trong MongoDB Atlas Network Access chưa?");
  console.error("   4. Cluster có đang hoạt động không?");
  console.error("\n📝 Connection string hiện tại:", mongoUri ? mongoUri.replace(/:[^:@]+@/, ':****@') : 'undefined');
  process.exit(1);
}

// User schema
const userSchema = new mongoose.Schema(
  {
    username: { type: String, required: true, unique: true, index: true },
    password: { type: String, required: true }, // In production, hash this!
    publicKey: { type: Object }, // JWK format
    createdAt: { type: Date, default: Date.now }
  },
  { versionKey: false }
);

const User = mongoose.model("User", userSchema);

// Message schema: lưu ciphertext thôi
const messageSchema = new mongoose.Schema(
  {
    roomId: { type: String, index: true }, // cho 1-1: sort 2 user thành roomId
    sender: String,
    receiver: String,
    // E2EE payload
    ciphertextB64: String,
    ivB64: String,
    senderPubJwk: Object, // public key của sender (để receiver derive key)
    createdAt: { type: Date, default: Date.now, index: true }
  },
  { versionKey: false }
);

const Message = mongoose.model("Message", messageSchema);

// ===== Auth Endpoints =====
app.post("/api/register", async (req, res) => {
  try {
    const { username, password, publicKey } = req.body;
    if (!username || !password) {
      return res.status(400).json({ error: "Username and password required" });
    }
    
    const existing = await User.findOne({ username });
    if (existing) {
      return res.status(400).json({ error: "Username already exists" });
    }
    
    const user = await User.create({ username, password, publicKey });
    res.json({ success: true, username: user.username });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.post("/api/login", async (req, res) => {
  try {
    const { username, password } = req.body;
    const user = await User.findOne({ username, password });
    
    if (!user) {
      return res.status(401).json({ error: "Invalid credentials" });
    }
    
    res.json({ success: true, username: user.username, publicKey: user.publicKey });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.post("/api/update-public-key", async (req, res) => {
  try {
    const { username, publicKey } = req.body;
    await User.findOneAndUpdate({ username }, { publicKey });
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get("/api/users", async (req, res) => {
  try {
    const users = await User.find({}, "username publicKey").limit(100);
    res.json(users);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get("/api/user/:username", async (req, res) => {
  try {
    // Decode username from URL
    const username = decodeURIComponent(req.params.username);
    const user = await User.findOne({ username: username }, "username publicKey");
    if (!user) {
      return res.status(404).json({ error: "User not found" });
    }
    res.json(user);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// REST: load lịch sử (server trả ciphertext về, client tự decrypt)
app.get("/api/messages/:roomId", async (req, res) => {
  const { roomId } = req.params;
  const msgs = await Message.find({ roomId }).sort({ createdAt: 1 }).limit(200);
  res.json(msgs);
});

// Get conversations for a user
app.get("/api/conversations/:username", async (req, res) => {
  try {
    // Decode username from URL
    const username = decodeURIComponent(req.params.username);
    const conversations = await Message.aggregate([
      {
        $match: {
          $or: [{ sender: username }, { receiver: username }]
        }
      },
      {
        $sort: { createdAt: -1 }
      },
      {
        $group: {
          _id: "$roomId",
          lastMessage: { $first: "$$ROOT" },
          sender: { $first: "$sender" },
          receiver: { $first: "$receiver" }
        }
      }
    ]);
    
    const result = conversations.map(conv => ({
      roomId: conv._id,
      peer: conv.sender === username ? conv.receiver : conv.sender,
      lastMessage: conv.lastMessage,
      unread: 0 // TODO: implement unread count
    }));
    
    res.json(result);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ===== WebSocket user registry =====
const clients = new Map(); // username -> ws

function makeRoomId(a, b) {
  return [a, b].sort().join("__");
}

wss.on("connection", (ws) => {
  ws.on("message", async (raw) => {
    let data;
    try {
      data = JSON.parse(raw.toString());
    } catch {
      return;
    }

    // 1) register user
    if (data.type === "register") {
      ws.username = data.username;
      clients.set(data.username, ws);
      ws.send(JSON.stringify({ type: "registered", username: data.username }));
      return;
    }

    // 2) forward + store encrypted message
    if (data.type === "e2ee_message") {
      const { sender, receiver, ciphertextB64, ivB64, senderPubJwk } = data;
      const roomId = makeRoomId(sender, receiver);

      // store to Mongo (ciphertext only)
      await Message.create({
        roomId,
        sender,
        receiver,
        ciphertextB64,
        ivB64,
        senderPubJwk
      });

      // forward to receiver if online
      const target = clients.get(receiver);
      if (target && target.readyState === 1) {
        target.send(JSON.stringify({ ...data, roomId }));
      }

      // optional: ack sender
      ws.send(JSON.stringify({ type: "sent_ack", roomId }));
      return;
    }
  });

  ws.on("close", () => {
    if (ws.username) clients.delete(ws.username);
  });
});

const PORT = process.env.PORT || 3000;

server.listen(PORT, () => {
  console.log("🚀 Server on port", PORT);
  console.log("🌐 Opening browser...");
  
  // Auto-open browser
  const url = `http://localhost:${PORT}`;
  const command = process.platform === 'win32' 
    ? `start ${url}` 
    : process.platform === 'darwin' 
    ? `open ${url}` 
    : `xdg-open ${url}`;
  
  exec(command, (error) => {
    if (error) {
      console.log("⚠️  Could not open browser automatically");
      console.log(`   Please open manually: ${url}`);
    } else {
      console.log(`✅ Browser opened: ${url}`);
    }
  });
});

