const express = require("express");
const bcrypt = require("bcryptjs");
const crypto = require("crypto");
const jwt = require("jsonwebtoken");

const Admin = require("../models/Admin");
const User = require("../models/User");
const ProductPrice = require("../models/ProductPrice");
const Question = require("../models/Question");
const LifelineUsage = require("../models/LifelineUsage");
const { revokeStudentSubscription } = require("../services/subscriptionLifecycle");

const CREDENTIAL_ALGO = "aes-256-gcm";
const CREDENTIAL_KEY = crypto.createHash("sha256")
    .update(String(process.env.CREDENTIAL_ENCRYPTION_KEY || process.env.JWT_SECRET || "change-this-secret"))
    .digest();

function encryptStudentPassword(password) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv(CREDENTIAL_ALGO, CREDENTIAL_KEY, iv);
    const encrypted = Buffer.concat([cipher.update(String(password), "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    return [iv.toString("base64url"), tag.toString("base64url"), encrypted.toString("base64url")].join(".");
}

function decryptStudentPassword(payload) {
    if (!payload || typeof payload !== "string") return null;
    try {
        const [ivB64, tagB64, dataB64] = payload.split(".");
        if (!ivB64 || !tagB64 || !dataB64) return null;
        const decipher = crypto.createDecipheriv(CREDENTIAL_ALGO, CREDENTIAL_KEY, Buffer.from(ivB64, "base64url"));
        decipher.setAuthTag(Buffer.from(tagB64, "base64url"));
        return Buffer.concat([decipher.update(Buffer.from(dataB64, "base64url")), decipher.final()]).toString("utf8");
    } catch { return null; }
}

const adminAuth = require("../middleware/adminAuth");
const router = express.Router();

// ===========================
// Admin controlled App Logo
// ===========================
router.get('/app-logo', async (req, res) => {
    try {
        const admin = await Admin.findOne({});
        res.json({ success:true, logo: admin?.appLogo || '' });
    } catch (err) { res.status(500).json({ success:false, message:'Could not load app logo' }); }
});

router.put('/app-logo', adminAuth, async (req, res) => {
    try {
        const { logo } = req.body || {};
        if (!logo || typeof logo !== 'string' || !logo.startsWith('data:image/')) {
            return res.status(400).json({ success:false, message:'Please upload a valid image.' });
        }
        // Keep payload small enough for JSON request limits and MongoDB document safety.
        if (logo.length > 2500000) return res.status(400).json({ success:false, message:'Logo image is too large. Please choose a smaller image.' });
        const admin = await Admin.findById(req.admin?.id || req.admin?._id);
        if (!admin) return res.status(404).json({ success:false, message:'Admin not found' });
        admin.appLogo = logo;
        await admin.save();
        res.json({ success:true, logo });
    } catch (err) { console.error('App logo save error:', err); res.status(500).json({ success:false, message:'Could not save app logo' }); }
});

router.delete('/app-logo', adminAuth, async (req, res) => {
    try {
        const admin = await Admin.findById(req.admin?.id || req.admin?._id);
        if (!admin) return res.status(404).json({ success:false, message:'Admin not found' });
        admin.appLogo = '';
        await admin.save();
        res.json({ success:true });
    } catch (err) { res.status(500).json({ success:false, message:'Could not remove app logo' }); }
});

// ===========================
// Admin-managed Login Gallery
// ===========================
router.get('/gallery', async (req, res) => {
    try {
        const admin = await Admin.findOne({}).select('galleryImages').lean();
        res.set('Cache-Control', 'no-store');
        res.json({ success: true, images: admin?.galleryImages || [] });
    } catch (err) { res.status(500).json({ success: false, message: 'Could not load gallery' }); }
});

router.put('/gallery', adminAuth, async (req, res) => {
    try {
        const images = req.body?.images;
        if (!Array.isArray(images) || images.length > 12) return res.status(400).json({ success: false, message: 'Upload up to 12 images.' });
        const cleaned = images.map(x => ({ title: String(x.title || '').trim().slice(0, 80), data: String(x.data || '') }));
        if (cleaned.some(x => !/^data:image\/(jpeg|jpg|png|webp|gif);base64,/i.test(x.data) || x.data.length > 400000)) {
            return res.status(400).json({ success: false, message: 'Each processed image must be WEBP and under 280 KB. Please reselect the original image so it can be compressed.' });
        }
        if (cleaned.reduce((n, x) => n + x.data.length, 0) > 4800000) return res.status(400).json({ success: false, message: 'Gallery is too large. Keep the total image size under about 3.5 MB.' });
        const admin = await Admin.findById(req.admin?.id || req.admin?._id);
        if (!admin) return res.status(404).json({ success: false, message: 'Admin not found' });
        admin.galleryImages = cleaned;
        await admin.save();
        res.set('Cache-Control', 'no-store');
        res.json({ success: true, images: admin.galleryImages });
    } catch (err) { console.error('Gallery save error:', err); res.status(500).json({ success: false, message: 'Could not save gallery' }); }
});

const QuizAnswerHistory = require("../models/QuizAnswerHistory");
const { ensureQuestionsSeeded } = require("./questions");
const { webpush, configureWebPush } = require("../services/webPush");

// ===========================
// Admin Login
// ===========================

router.post("/login", async (req, res) => {

    try {

        const { username, password } = req.body;

        const admin = await Admin.findOne({ username });

        if (!admin) {
            return res.status(404).json({
                success: false,
                message: "Admin Not Found"
            });
        }

        const match = await bcrypt.compare(password, admin.password);

        if (!match) {
            return res.status(401).json({
                success: false,
                message: "Wrong Password"
            });
        }

        const token = jwt.sign(
            { id: admin._id, role: "admin", tokenVersion: Number(admin.tokenVersion || 0) },
            process.env.JWT_SECRET,
            { expiresIn: "7d" }
        );

        res.json({
            success: true,
            token,
            admin: { id:String(admin._id), name:admin.name || admin.username, username:admin.username }
        });

    } catch (err) {

        res.status(500).json({
            success: false,
            message: err.message
        });

    }

});

// ===========================
// Admin Account Management
// ===========================

router.get("/accounts", adminAuth, async (req, res) => {
    try {
        const admins = await Admin.find({}).select("name username createdAt updatedAt").sort({createdAt:1}).lean();
        res.json({success:true, admins:admins.map(a => ({
            id:String(a._id), name:a.name || a.username, username:a.username,
            createdAt:a.createdAt || null, updatedAt:a.updatedAt || null,
            isCurrent:String(a._id) === String(req.admin.id)
        }))});
    } catch (err) { res.status(500).json({success:false,message:err.message}); }
});

router.post("/accounts", adminAuth, async (req, res) => {
    try {
        const name=String(req.body.name || "").trim();
        const username=String(req.body.username || "").trim();
        const password=String(req.body.password ?? "");
        if(!name || !username || !password) return res.status(400).json({success:false,message:"Name, username and password are required."});
        if(await Admin.findOne({username}).select("_id").lean()) return res.status(409).json({success:false,message:"This admin username already exists."});
        const hash=await bcrypt.hash(password,10);
        const admin=await Admin.create({name,username,password:hash,tokenVersion:0});
        res.json({success:true,message:"Admin created successfully.",admin:{id:String(admin._id),name,username}});
    } catch(err) { res.status(500).json({success:false,message:err.message}); }
});

router.put("/accounts/:id", adminAuth, async (req, res) => {
    try {
        const admin=await Admin.findById(req.params.id);
        if(!admin) return res.status(404).json({success:false,message:"Admin not found."});
        const name=String(req.body.name ?? admin.name ?? admin.username).trim();
        const username=String(req.body.username ?? admin.username).trim();
        const hasPassword=Object.prototype.hasOwnProperty.call(req.body,"password");
        const password=hasPassword ? String(req.body.password ?? "") : "";
        if(!name || !username) return res.status(400).json({success:false,message:"Name and username are required."});
        if(hasPassword && !password) return res.status(400).json({success:false,message:"Password cannot be empty."});
        const duplicate=await Admin.findOne({username,_id:{$ne:admin._id}}).select("_id").lean();
        if(duplicate) return res.status(409).json({success:false,message:"This admin username already exists."});
        admin.name=name; admin.username=username;
        if(hasPassword) admin.password=await bcrypt.hash(password,10);
        admin.tokenVersion=Number(admin.tokenVersion || 0)+1;
        await admin.save();
        res.json({success:true,message:"Admin updated successfully."});
    } catch(err) { res.status(500).json({success:false,message:err.message}); }
});

router.delete("/accounts/:id", adminAuth, async (req, res) => {
    try {
        const id=String(req.params.id);
        const admin=await Admin.findById(id);
        if(!admin) return res.status(404).json({success:false,message:"Admin not found."});
        if(id===String(req.admin.id)) return res.status(400).json({success:false,message:"You cannot delete the admin account currently being used."});
        if(await Admin.countDocuments()<=1) return res.status(400).json({success:false,message:"At least one admin account must remain."});
        await Admin.deleteOne({_id:id});
        res.json({success:true,message:"Admin deleted successfully."});
    } catch(err) { res.status(500).json({success:false,message:err.message}); }
});

router.get("/me", adminAuth, async (req,res)=>res.json({success:true,admin:req.admin}));

// ===========================
// Force logout all students + keep student login locked
// ===========================
router.get("/user-login-lock-status", adminAuth, async (req, res) => {
    try {
        const admin = await Admin.findById(req.admin.id).select("userLoginLocked").lean();
        return res.json({
            success: true,
            userLoginLocked: !!admin?.userLoginLocked
        });
    } catch (err) {
        return res.status(500).json({ success: false, message: err.message });
    }
});

router.post("/force-logout-all-users", adminAuth, async (req, res) => {
    try {
        const admin = await Admin.findById(req.admin.id);
        if (!admin) return res.status(401).json({ success: false, message: "Admin Not Found" });

        const result = await User.updateMany(
            { isDeleted: { $ne: true } },
            {
                $inc: { sessionVersion: 1 },
                $set: { isOnline: false }
            }
        );

        admin.userLoginLocked = true;
        await admin.save();

        res.json({
            success: true,
            userLoginLocked: true,
            message: "All student sessions have been logged out. Student login is now locked until admin enables it.",
            affectedUsers: result.modifiedCount ?? result.nModified ?? 0
        });
    } catch (err) {
        console.error("Force Logout All Error:", err);
        res.status(500).json({ success: false, message: err.message });
    }
});

router.post("/enable-all-users", adminAuth, async (req, res) => {
    try {
        const admin = await Admin.findByIdAndUpdate(
            req.admin.id,
            { userLoginLocked: false },
            { new: true }
        );
        if (!admin) return res.status(401).json({ success: false, message: "Admin Not Found" });
        return res.json({
            success: true,
            userLoginLocked: false,
            message: "Student login has been enabled again."
        });
    } catch (err) {
        return res.status(500).json({ success: false, message: err.message });
    }
});

// ===========================
// Dashboard
// ===========================

router.get("/dashboard", adminAuth, async (req, res) => {

    try {

        await ensureQuestionsSeeded();
        // Aggregate lightweight dashboard totals in MongoDB rather than loading every
        // full student document (which may contain base64 payment/student images).
        const [totals] = await User.aggregate([
            { $match: { isDeleted: { $ne: true } } },
            { $group: {
                _id: null,
                totalUsers: { $sum: 1 },
                totalWallet: { $sum: { $ifNull: ["$wallet", 0] } },
                totalEarn: { $sum: { $ifNull: ["$totalEarn", 0] } },
                totalQuestionsAnswered: { $sum: { $ifNull: ["$totalQuestionsAnswered", 0] } }
            } }
        ]);
        // Only retrieve the small withdrawal-status arrays for the pending count.
        const withdrawalUsers = await User.find({ isDeleted: { $ne: true } }).select("withdrawRequests.status").lean();
        const pendingWithdraw = withdrawalUsers.reduce((sum, user) => sum + (user.withdrawRequests || []).filter(w => String(w.status || "Pending").toLowerCase() === "pending").length, 0);
        const questionBankTotal = await Question.countDocuments();
        const stats = totals || { totalUsers: 0, totalWallet: 0, totalEarn: 0, totalQuestionsAnswered: 0 };

        res.json({
            success: true,
            totalUsers: stats.totalUsers || 0,
            totalWallet: stats.totalWallet || 0,
            totalEarn: stats.totalEarn || 0,
            totalQuestionsAnswered: stats.totalQuestionsAnswered || 0,
            questionBankTotal,
            pendingWithdraw
        });

    } catch (err) {

        res.status(500).json({

            success: false,

            message: err.message

        });

    }

});

// ===========================
// India (IST) date helper
// ===========================
function todayKey() {
    return new Intl.DateTimeFormat("en-CA", {
        timeZone: "Asia/Kolkata",
        year: "numeric",
        month: "2-digit",
        day: "2-digit"
    }).format(new Date());
}

// ===========================
// All Users
// Online / Offline Status
// ===========================

// ===========================
// LIVE STUDENT PRESENCE (lightweight)
// ===========================
// This endpoint is intentionally separate from /users so the admin can poll
// presence every second without repeatedly loading all wallet/activity data.
router.get("/presence", adminAuth, async (req, res) => {
    try {
        res.set("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
        res.set("Pragma", "no-cache");
        res.set("Expires", "0");

        const ONLINE_TIMEOUT = 12000;
        const now = Date.now();
        const users = await User.find({ isDeleted: { $ne: true } })
            .select("name lastSeen isBlocked")
            .lean();

        const presence = users.map(u => {
            const lastSeenMs = u.lastSeen ? new Date(u.lastSeen).getTime() : 0;
            const isOnline = lastSeenMs > 0 && (now - lastSeenMs) <= ONLINE_TIMEOUT;
            return {
                id: String(u._id),
                name: u.name || "Unknown",
                lastSeen: u.lastSeen || null,
                isBlocked: !!u.isBlocked,
                isOnline
            };
        });

        return res.json({ success: true, serverTime: now, onlineTimeout: ONLINE_TIMEOUT, users: presence });
    } catch (err) {
        console.error("Admin presence error:", err);
        return res.status(500).json({ success: false, message: err.message });
    }
});

router.get("/users", adminAuth, async (req, res) => {

    try {
        res.set("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
        res.set("Pragma", "no-cache");
        res.set("Expires", "0");

        const users = await User.find({ isDeleted: { $ne: true } })
            .select("-password -bookPurchase.paymentScreenshot -tabletPurchase.paymentScreenshot -tabletPurchase.studentPhoto -tabletPurchase.studentMarksheet -subscriptionPaymentScreenshot")
            .lean();

        const currentTime = Date.now();

        const updatedUsers = users.map(user => {

            let online = false;

            // જો lastSeen ઉપલબ્ધ છે
            if (user.lastSeen) {

                const lastSeenTime =
                    new Date(user.lastSeen).getTime();

                const difference =
                    currentTime - lastSeenTime;

                const ONLINE_TIMEOUT = 12000; // Offline after 3 seconds without heartbeat

                if (difference <= ONLINE_TIMEOUT) {
                    online = true;
                }

            }

            const userData = (user && typeof user.toObject === "function") ? user.toObject() : user;
            const today = todayKey();

            // If the student has not answered anything today,
            // show today's count as 0 without modifying the database.
            const dailyQuestionsAnswered =
                userData.dailyQuestionsDate === today
                    ? Number(userData.dailyQuestionsAnswered || 0)
                    : 0;

            return {

                ...userData,

                isOnline: online,

                // Questions answered today (resets automatically each new day).
                dailyQuestionsAnswered,

                dailyQuestionsDate: today,
                activityStats: {
                    counts: Object.fromEntries(userData.activityCounts ? (userData.activityCounts instanceof Map ? userData.activityCounts : Object.entries(userData.activityCounts)) : []),
                    correct: Object.fromEntries(userData.activityCorrect ? (userData.activityCorrect instanceof Map ? userData.activityCorrect : Object.entries(userData.activityCorrect)) : []),
                    wrong: Object.fromEntries(userData.activityWrong ? (userData.activityWrong instanceof Map ? userData.activityWrong : Object.entries(userData.activityWrong)) : []),
                    earn: Object.fromEntries(userData.activityEarn ? (userData.activityEarn instanceof Map ? userData.activityEarn : Object.entries(userData.activityEarn)) : []),
                    deduct: Object.fromEntries(userData.activityDeduct ? (userData.activityDeduct instanceof Map ? userData.activityDeduct : Object.entries(userData.activityDeduct)) : []),
                    tabChanges: Object.fromEntries(userData.activityTabChanges ? (userData.activityTabChanges instanceof Map ? userData.activityTabChanges : Object.entries(userData.activityTabChanges)) : [])
                }

            };

        });

        res.json({

            success: true,

            users: updatedUsers

        });

    } catch (err) {

        console.error("Users API Error:", err);

        res.status(500).json({

            success: false,

            message: err.message

        });

    }

});

// ===========================
// Student Login Credentials
// ===========================
// Passwords are stored as bcrypt hashes, so an existing password cannot be
// safely recovered/displayed. Admin can view the login ID (mobile) and set a
// new password. The new password is also immediately invalidated on all old
// sessions.
router.get("/user-credentials/:id", adminAuth, async (req, res) => {
    try {
        const user = await User.findById(req.params.id).select("name mobile passwordEncrypted").lean();
        if (!user) {
            return res.status(404).json({ success: false, message: "Student not found" });
        }

        return res.json({
            success: true,
            credentials: {
                id: String(user.mobile || ""),
                mobile: String(user.mobile || ""),
                name: String(user.name || "Student"),
                password: decryptStudentPassword(user.passwordEncrypted),
                passwordRecoverable: Boolean(user.passwordEncrypted),
                message: user.passwordEncrypted
                    ? "Password is available because this account was registered after credential viewing was enabled."
                    : "This older account has no recoverable encrypted password. Set a new password below."
            }
        });
    } catch (err) {
        console.error("User credentials API Error:", err);
        return res.status(500).json({ success: false, message: err.message });
    }
});

router.put("/user-credentials/:id", adminAuth, async (req, res) => {
    try {
        const password = String(req.body.password || "");

        if (password.length < 1) {
            return res.status(400).json({
                success: false,
                message: "Password cannot be empty."
            });
        }

        const user = await User.findById(req.params.id);
        if (!user) {
            return res.status(404).json({ success: false, message: "Student not found" });
        }

        user.password = await bcrypt.hash(password, 10);
        user.passwordEncrypted = encryptStudentPassword(password);

        // Invalidate every existing student session after a password change.
        user.sessionVersion = Number(user.sessionVersion || 0) + 1;
        user.activeSessionId = "";
        user.activeDeviceId = "";

        await user.save();

        return res.json({
            success: true,
            message: "Student password changed successfully.",
            credentials: {
                id: String(user.mobile || ""),
                mobile: String(user.mobile || ""),
                name: String(user.name || "Student"),
                passwordChanged: true
            }
        });
    } catch (err) {
        console.error("Change student password API Error:", err);
        return res.status(500).json({ success: false, message: err.message });
    }
});

// ===========================
// Update Wallet
// ===========================

router.put("/wallet/:id", adminAuth, async (req, res) => {

    try {

        const { wallet } = req.body;

        await User.findByIdAndUpdate(

            req.params.id,

            {

                wallet

            }

        );

        res.json({

            success: true,

            message: "Wallet Updated"

        });

    } catch (err) {

        res.status(500).json({

            success: false,

            message: err.message

        });

    }

});

// ===========================
// Update Total Earn
// ===========================

router.put("/total-earn/:id", adminAuth, async (req, res) => {

    try {

        const totalEarn = Number(req.body.totalEarn);

        if (!Number.isFinite(totalEarn) || totalEarn < 0) {
            return res.status(400).json({
                success: false,
                message: "Enter a valid non-negative Total Earn amount"
            });
        }

        const user = await User.findByIdAndUpdate(
            req.params.id,
            { totalEarn },
            { new: true }
        );

        if (!user) {
            return res.status(404).json({
                success: false,
                message: "User Not Found"
            });
        }

        return res.json({
            success: true,
            message: "Total Earn Updated",
            totalEarn: Number(user.totalEarn || 0)
        });

    } catch (err) {

        return res.status(500).json({
            success: false,
            message: err.message
        });

    }

});

// ===========================
// Delete User
// ===========================

router.delete("/user/:id", adminAuth, async (req, res) => {

    try {

        const user = await User.findById(req.params.id);

        if (!user) {
            return res.status(404).json({
                success: false,
                message: "User Not Found"
            });
        }

        // Permanent users are protected from deletion.
        if (user.isPermanent) {
            return res.status(400).json({
                success: false,
                message: "Permanent user cannot be deleted."
            });
        }

        // Soft delete: keep the complete user data so it can be restored.
        user.isDeleted = true;
        user.deletedAt = new Date();
        user.isOnline = false;

        await user.save();

        return res.json({
            success: true,
            message: "User moved to Deleted Users. Data is safe and can be restored."
        });

    } catch (err) {

        return res.status(500).json({
            success: false,
            message: err.message
        });

    }

});

// ===========================
// Deleted Users
// ===========================

router.get("/deleted-users", adminAuth, async (req, res) => {

    try {

        const users = await User.find({ isDeleted: true }).select("-password").sort({
            deletedAt: -1
        });

        return res.json({
            success: true,
            users
        });

    } catch (err) {

        return res.status(500).json({
            success: false,
            message: err.message
        });

    }

});

// ===========================
// Restore Deleted User
// ===========================

// Permanently delete a student already in Deleted Users / Recycle Bin.
router.delete("/permanent-delete-user/:id", adminAuth, async (req, res) => {
    try {
        const user = await User.findById(req.params.id);
        if (!user) return res.status(404).json({ success: false, message: "User Not Found" });
        if (!user.isDeleted) return res.status(400).json({ success: false, message: "Student must be in Deleted Users first." });
        await User.deleteOne({ _id: req.params.id });
        return res.json({ success: true, message: "Student permanently deleted." });
    } catch (err) {
        return res.status(500).json({ success: false, message: err.message });
    }
});

router.put("/restore-user/:id", adminAuth, async (req, res) => {

    try {

        const user = await User.findById(req.params.id);

        if (!user) {
            return res.status(404).json({
                success: false,
                message: "User Not Found"
            });
        }

        user.isDeleted = false;
        user.deletedAt = null;
        user.isOnline = false;

        await user.save();

        return res.json({
            success: true,
            message: "User Restored Successfully"
        });

    } catch (err) {

        return res.status(500).json({
            success: false,
            message: err.message
        });

    }

});

router.get("/withdraws", adminAuth, async (req, res) => {
    try {
        const users = await User.find({ isDeleted: { $ne: true } }).select("-password");
        const withdraws = [];

        users.forEach(user => {
            (user.withdrawRequests || []).forEach(request => {
                withdraws.push({

                    userId: String(user._id),

                    name: request.fullName || user.name || "-",

                    mobile: request.mobileNumber || user.mobile || "-",

                    amount: Number(request.amount || 0),

                    status: request.status || "Pending",

                    paymentMethod: request.paymentMethod || "",

                    upiId: request.upiId || "",

                    bankName: request.bankName || "",

                    accountHolderName: request.accountHolderName || "",

                    accountNumber: request.accountNumber || "",

                    ifscCode: request.ifscCode || "",

                    transactionId: request.transactionId || "",

                    paidAt: request.paidAt || null,

                    date: request.date || request.createdAt || user.createdAt,

                    requestId: String(request._id)

                });
            });
        });

        // Latest requests first
        withdraws.sort((a, b) => new Date(b.date || 0) - new Date(a.date || 0));

        return res.json({
            success: true,
            withdraws
        });

    } catch (err) {
        console.error("Load Withdraws Error:", err);
        return res.status(500).json({
            success: false,
            message: err.message
        });
    }
});

// ===========================
// Mark Withdraw as Paid
// Admin pays student manually
// ===========================

router.put("/withdraw/paid/:userId/:requestId", adminAuth, async (req, res) => {

    try {

        const { transactionId } = req.body;

        if (!transactionId || !String(transactionId).trim()) {

            return res.status(400).json({
                success: false,
                message: "Transaction ID is required"
            });

        }

        const user = await User.findById(req.params.userId);

        if (!user) {

            return res.status(404).json({
                success: false,
                message: "User Not Found"
            });

        }

        const request = user.withdrawRequests.id(req.params.requestId);

        if (!request) {

            return res.status(404).json({
                success: false,
                message: "Request Not Found"
            });

        }

        // Only Approved request can be marked as Paid
        if (request.status !== "Approved") {

            return res.status(400).json({
                success: false,
                message: "Only Approved withdraw can be marked as Paid"
            });

        }

        request.status = "Paid";

        // Save payment transaction ID
        request.transactionId = String(transactionId).trim();

        // Save payment date
        request.paidAt = new Date();

        await user.save();

        return res.json({

            success: true,

            message: "Payment marked as Paid successfully",

            transactionId: request.transactionId,

            paidAt: request.paidAt,

            request: request

        });

    } catch (err) {

        console.error("Mark Withdraw Paid Error:", err);

        return res.status(500).json({

            success: false,

            message: err.message

        });

    }

});

// ===========================
// Approve Withdraw
// ===========================
router.put("/withdraw/approve/:userId/:requestId", adminAuth, async (req, res) => {

    try {

        const user = await User.findById(req.params.userId);

        if (!user) {
            return res.status(404).json({
                success: false,
                message: "User Not Found"
            });
        }

        const request = user.withdrawRequests.id(req.params.requestId);

        if (!request) {
            return res.status(404).json({
                success: false,
                message: "Request Not Found"
            });
        }

        if (request.status !== "Pending") {
            return res.status(400).json({
                success: false,
                message: "Request already " + request.status
            });
        }

        request.status = "Approved";

        await user.save();

        return res.json({
            success: true,
            message: "Withdraw Approved Successfully",
            request
        });

    } catch (err) {

        return res.status(500).json({
            success: false,
            message: err.message
        });

    }

});

router.put("/withdraw/reject/:userId/:requestId", adminAuth, async (req, res) => {
    try {
        const user = await User.findById(req.params.userId);

        if (!user) {
            return res.status(404).json({
                success: false,
                message: "User Not Found"
            });
        }

        const request = user.withdrawRequests.id(req.params.requestId);

        if (!request) {
            return res.status(404).json({
                success: false,
                message: "Request Not Found"
            });
        }

        if (request.status !== "Pending") {
            return res.status(400).json({
                success: false,
                message: "This request is already " + request.status
            });
        }

        request.status = "Rejected";

        // Refund the locked withdraw amount to the student's wallet.
        user.wallet = Number(user.wallet || 0) + Number(request.amount || 0);

        await user.save();

        return res.json({
            success: true,
            message: "Withdraw Rejected and amount refunded",
            wallet: user.wallet,
            request: request
        });

    } catch (err) {
        console.error("Reject Withdraw Error:", err);
        return res.status(500).json({
            success: false,
            message: err.message
        });
    }
});

router.delete("/withdraw/delete/:userId/:requestId", adminAuth, async (req, res) => {

    try {

        const user = await User.findById(req.params.userId);

        if (!user) {
            return res.status(404).json({
                success: false,
                message: "User Not Found"
            });
        }

        const request = user.withdrawRequests.id(req.params.requestId);

        if (!request) {

            return res.status(404).json({
                success: false,
                message: "Request Not Found"
            });

        }

        request.deleteOne();   // અથવા request.remove(); (Mongoose version પ્રમાણે)

        await user.save();

        res.json({

            success: true,
            message: "Withdraw Request Deleted"

        });

    } catch (err) {

        res.status(500).json({

            success: false,
            message: err.message

        });

    }

});

// ===========================
// Unblock Student
// ===========================
router.put("/unblock/:id", adminAuth, async (req, res) => {

    try {

        const user = await User.findById(req.params.id);

        if (!user) {
            return res.status(404).json({
                success: false,
                message: "User Not Found"
            });
        }

        user.isBlocked = false;
        user.blockUntil = null;
        user.permanentBlocked = false;
        user.warningCount = 0;
        user.blockCount = 0;
        user.blockReason = "";

        // Admin unblock restores the student to a fresh warning/block cycle.
        user.warningCount = 0;
        user.blockCount = 0;
        user.permanentBlocked = false;

        // Reset online status (optional)
        user.lastSeen = new Date();
        user.isOnline = false;

        await user.save();

        return res.json({
            success: true,
            message: "Student Unblocked Successfully. Warning count has been reset."
        });

    } catch (err) {

        res.status(500).json({
            success: false,
            message: err.message
        });

    }

});



// ===========================
// Push Notification Configuration / Status
// ===========================
router.get("/notification/status", adminAuth, async (req, res) => {
    const publicKey = String(process.env.VAPID_PUBLIC_KEY || "").trim();
    const privateKey = String(process.env.VAPID_PRIVATE_KEY || "").trim();
    const subject = String(process.env.VAPID_SUBJECT || "").trim();

    return res.json({
        success: true,
        configured: Boolean(publicKey && privateKey && subject),
        hasPublicKey: Boolean(publicKey),
        hasPrivateKey: Boolean(privateKey),
        hasSubject: Boolean(subject),
        message: publicKey && privateKey && subject
            ? "Web Push is configured"
            : "Vercel Environment Variables VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY and VAPID_SUBJECT are required"
    });
});

// ===========================
// Send Push Notification to One Student
// ===========================
router.post("/notification/send/:userId", adminAuth, async (req, res) => {
    try {
        const { title, message, url } = req.body || {};

        const cleanTitle = String(title || "").trim();
        const cleanMessage = String(message || "").trim();

        if (!cleanTitle) {
            return res.status(400).json({
                success: false,
                message: "Notification title is required"
            });
        }

        if (!cleanMessage) {
            return res.status(400).json({
                success: false,
                message: "Notification message is required"
            });
        }

        const user = await User.findById(req.params.userId);

        if (!user) {
            return res.status(404).json({
                success: false,
                message: "Student not found"
            });
        }

        const subscriptions = Array.isArray(user.pushSubscriptions)
            ? user.pushSubscriptions
            : [];

        if (!subscriptions.length) {
            return res.status(400).json({
                success: false,
                message: "This student has not enabled notifications on any device."
            });
        }

        configureWebPush();

        const payload = JSON.stringify({
            title: cleanTitle.slice(0, 100),
            body: cleanMessage.slice(0, 500),
            url: String(url || "/earn.html"),
            icon: "/icon-192.png",
            badge: "/icon-192.png",
            tag: "admin-notification",
            requireInteraction: false
        });

        const results = await Promise.allSettled(
            subscriptions.map(subscription =>
                webpush.sendNotification(
                    subscription.toObject ? subscription.toObject() : subscription,
                    payload
                )
            )
        );

        const staleEndpoints = [];
        let sent = 0;

        results.forEach((result, index) => {
            if (result.status === "fulfilled") {
                sent++;
                return;
            }

            const statusCode = result.reason?.statusCode;
            if (statusCode === 404 || statusCode === 410) {
                staleEndpoints.push(subscriptions[index].endpoint);
            }

            console.error(
                "Push notification error:",
                result.reason?.message || result.reason
            );
        });

        if (staleEndpoints.length) {
            user.pushSubscriptions = subscriptions.filter(
                subscription => !staleEndpoints.includes(subscription.endpoint)
            );
            await user.save();
        }

        if (sent === 0) {
            return res.status(502).json({
                success: false,
                message: "Notification could not be delivered. The saved device subscription may have expired."
            });
        }

        return res.json({
            success: true,
            message: `Notification sent to ${user.name}`,
            devicesSent: sent,
            staleDevicesRemoved: staleEndpoints.length
        });
    } catch (err) {
        console.error("Send notification error:", err);
        return res.status(500).json({
            success: false,
            message: err.message
        });
    }
});


// ===========================
// Send Push Notification to All Students
// ===========================
router.post("/notification/send-all", adminAuth, async (req, res) => {
    try {
        const cleanTitle = String(req.body?.title || "").trim();
        const cleanMessage = String(req.body?.message || "").trim();

        if (!cleanTitle) return res.status(400).json({ success: false, message: "Notification title is required" });
        if (!cleanMessage) return res.status(400).json({ success: false, message: "Notification message is required" });

        const users = await User.find({
            isDeleted: { $ne: true },
            "pushSubscriptions.0": { $exists: true }
        });

        configureWebPush();

        const payload = JSON.stringify({
            title: cleanTitle.slice(0, 100),
            body: cleanMessage.slice(0, 500),
            url: String(req.body?.url || "/earn.html"),
            icon: "/icon-192.png",
            badge: "/icon-192.png",
            tag: "admin-notification-all",
            requireInteraction: false
        });

        let sent = 0;
        let devices = 0;
        let staleRemoved = 0;

        for (const user of users) {
            const subscriptions = Array.isArray(user.pushSubscriptions) ? user.pushSubscriptions : [];
            devices += subscriptions.length;

            const results = await Promise.allSettled(
                subscriptions.map(subscription =>
                    webpush.sendNotification(
                        subscription.toObject ? subscription.toObject() : subscription,
                        payload
                    )
                )
            );

            const stale = [];
            results.forEach((result, index) => {
                if (result.status === "fulfilled") sent++;
                else if ([404, 410].includes(result.reason?.statusCode)) stale.push(subscriptions[index].endpoint);
            });

            if (stale.length) {
                user.pushSubscriptions = subscriptions.filter(sub => !stale.includes(sub.endpoint));
                staleRemoved += stale.length;
                await user.save();
            }
        }

        return res.json({
            success: true,
            message: `Notification sent to all subscribed students. Devices delivered: ${sent}.`,
            usersTargeted: users.length,
            devicesTargeted: devices,
            devicesSent: sent,
            staleDevicesRemoved: staleRemoved
        });
    } catch (err) {
        console.error("Send all notification error:", err);
        return res.status(500).json({ success: false, message: err.message });
    }
});

// ===========================
// Admin Control Center - Real DB Data
// ===========================
router.get("/control-center", adminAuth, async (req, res) => {
    try {
        const today = todayKey();
        const users = await User.find({ isDeleted: { $ne: true } })
            .select("-password")
            .lean();

        const now = Date.now();
        const onlineTimeout = 12000;

        const mapped = users.map(u => ({
            ...u,
            _id: String(u._id),
            isOnline: !!u.lastSeen && (now - new Date(u.lastSeen).getTime()) <= onlineTimeout,
            dailyQuestionsAnswered: u.dailyQuestionsDate === today
                ? Number(u.dailyQuestionsAnswered || 0)
                : 0,
            totalQuestionsAnswered: Number(u.totalQuestionsAnswered || 0),
            spinCycleQuestionsAnswered: u.dailyQuestionsDate === today
                ? Number(u.spinCycleQuestionsAnswered ?? u.dailyQuestionsAnswered ?? 0)
                : 0,
            spinRemaining: u.dailyQuestionsDate === today
                ? Math.max(0, 100 - Number(u.spinCycleQuestionsAnswered ?? u.dailyQuestionsAnswered ?? 0))
                : 100,
            wallet: Number(u.wallet || 0),
            totalEarn: Number(u.totalEarn || 0),
            warningCount: Number(u.warningCount || 0),
            spinEligible: u.dailyQuestionsDate === today &&
                Number(u.spinCycleQuestionsAnswered ?? u.dailyQuestionsAnswered ?? 0) >= 100
        }));

        const stats = {
            students: mapped.length,
            online: mapped.filter(u => u.isOnline).length,
            blocked: mapped.filter(u => u.isBlocked).length,
            warnings: mapped.reduce((n,u) => n + u.warningCount, 0),
            wallet: mapped.reduce((n,u) => n + u.wallet, 0),
            questions: mapped.reduce((n,u) => n + u.dailyQuestionsAnswered, 0),
            totalQuestions: mapped.reduce((n,u) => n + u.totalQuestionsAnswered, 0),
            totalEarn: mapped.reduce((n,u) => n + u.totalEarn, 0),
            completed100: mapped.filter(u => u.spinEligible).length,
            spins: mapped.reduce((n,u) => n + Number(u.spinCount || 0), 0)
        };

        const withdrawals = [];
        mapped.forEach(u => (u.withdrawRequests || []).forEach(w => {
            withdrawals.push({
                userId: u._id,
                name: w.fullName || u.name || "-",
                amount: Number(w.amount || 0),
                status: w.status || "Pending",
                date: w.date || u.createdAt
            });
        }));

        return res.json({ success: true, stats, users: mapped, withdrawals });
    } catch (err) {
        console.error("Control Center Error:", err);
        return res.status(500).json({ success:false, message:err.message });
    }
});

router.get("/control-center/user/:id", adminAuth, async (req,res) => {
    try {
        const user = await User.findById(req.params.id).select("-password").lean();
        if (!user) return res.status(404).json({success:false,message:"User Not Found"});
        return res.json({success:true,user});
    } catch(err) {
        return res.status(500).json({success:false,message:err.message});
    }
});

router.put("/control-center/block/:id", adminAuth, async (req,res) => {
    try {
        const user = await User.findById(req.params.id);
        if(!user) return res.status(404).json({success:false,message:"User Not Found"});
        user.isBlocked = true;
        user.permanentBlocked = true;
        user.blockUntil = null;
        user.blockAt = new Date();
        user.blockReason = String(req.body.reason || "Blocked by admin").slice(0,300);
        user.wallet = 0;
        // Manual blocking also revokes the current subscription. A new
        // subscription must be approved after the block is over.
        user.subscriptionStatus = "inactive";
        user.subscriptionAccess = false;
        user.subscriptionPaymentReference = "";
        user.subscriptionRequestedAt = null;
        user.subscriptionConfirmedAt = null;
        user.subscriptionConfirmedBy = null;
        user.subscriptionAdminNote = "Subscription revoked because account was blocked.";
        user.sessionVersion = Number(user.sessionVersion || 0) + 1;
        await user.save();
        return res.json({success:true,message:"Student blocked"});
    } catch(err){ return res.status(500).json({success:false,message:err.message}); }
});

router.put("/control-center/unblock/:id", adminAuth, async (req,res) => {
    try {
        const user = await User.findById(req.params.id);
        if(!user) return res.status(404).json({success:false,message:"User Not Found"});
        user.isBlocked = false;
        user.blockUntil = null;
        user.permanentBlocked = false;
        user.warningCount = 0;
        user.blockCount = 0;
        user.blockReason = "";
        await user.save();
        return res.json({success:true,message:"Student unblocked"});
    } catch(err){ return res.status(500).json({success:false,message:err.message}); }
});

router.post("/control-center/warning/:id", adminAuth, async (req,res) => {
    try {
        const user = await User.findById(req.params.id);
        if(!user) return res.status(404).json({success:false,message:"User Not Found"});

        const reason = String(req.body.reason || "Admin warning").slice(0,500);
        user.warningCount = Number(user.warningCount || 0) + 1;
        user.warningHistory = user.warningHistory || [];
        user.warningHistory.push({ time:new Date(), reason });

        if(user.warningCount >= 4){
            user.warningCount = 0;
            user.blockCount = Number(user.blockCount || 0) + 1;
            user.blockAt = new Date();
            user.wallet = 0;
            user.isBlocked = true;
            // A final anti-cheat block ends the current subscription.
            // After the 3-hour timer, the student must purchase again and
            // wait for Admin confirmation before app access returns.
            user.subscriptionStatus = "inactive";
            user.subscriptionAccess = false;
            user.subscriptionPaymentReference = "";
            user.subscriptionRequestedAt = null;
            user.subscriptionConfirmedAt = null;
            user.subscriptionConfirmedBy = null;
            user.subscriptionAdminNote = "Subscription revoked because of anti-cheat block.";
            user.sessionVersion = Number(user.sessionVersion || 0) + 1;

            user.permanentBlocked = true;
            user.blockUntil = null;
            user.blockReason = "Automatic permanent block after warnings — ₹200 payment required";
            await revokeStudentSubscription(user, "Subscription deleted because account was blocked permanently.");
        }

        await user.save();
        return res.json({
            success:true,
            message:user.permanentBlocked
              ? "Student permanently blocked: ₹200 payment required before access can be restored"
              : `Warning ${user.warningCount}/4 added`,
            warningCount:user.warningCount,
            blockCount:Number(user.blockCount||0),
            isBlocked:user.isBlocked,
            permanentBlocked:!!user.permanentBlocked,
            remainingMs:user.isBlocked && user.blockUntil ? Math.max(0,new Date(user.blockUntil).getTime()-Date.now()) : 0
        });
    } catch(err){ return res.status(500).json({success:false,message:err.message}); }
});

router.put("/control-center/wallet/:id", adminAuth, async (req,res) => {
    try {
        const amount = Number(req.body.amount);
        const reason = String(req.body.reason || "Admin wallet adjustment").slice(0,500);
        if(!Number.isFinite(amount)) return res.status(400).json({success:false,message:"Invalid amount"});
        const user = await User.findById(req.params.id);
        if(!user) return res.status(404).json({success:false,message:"User Not Found"});
        const before = Number(user.wallet || 0);
        user.wallet = Math.max(0, before + amount);
        if(amount > 0) user.totalEarn = Number(user.totalEarn || 0) + amount;
        user.walletTransactions = user.walletTransactions || [];
        user.walletTransactions.push({
            time:new Date(),
            type:amount >= 0 ? "CREDIT" : "DEBIT",
            amount,
            reason,
            adminId:String(req.user?.id || "")
        });
        await user.save();
        return res.json({success:true,message:"Wallet updated",wallet:user.wallet,totalEarn:user.totalEarn});
    } catch(err){ return res.status(500).json({success:false,message:err.message}); }
});

router.put("/control-center/reset-questions/:id", adminAuth, async (req,res) => {
    try {
        const user=await User.findById(req.params.id);
        if(!user) return res.status(404).json({success:false,message:"User Not Found"});
        user.dailyQuestionsAnswered=0;
        user.spinCycleQuestionsAnswered=0;
        user.dailyQuestionsDate=todayKey();
        user.answeredQuestionIds=[];
        await user.save();
        return res.json({success:true,message:"Today's question count reset"});
    } catch(err){ return res.status(500).json({success:false,message:err.message}); }
});

router.put("/control-center/reset-spin/:id", adminAuth, async (req,res) => {
    try {
        const user=await User.findById(req.params.id);
        if(!user) return res.status(404).json({success:false,message:"User Not Found"});
        user.lastSpinDate="";
        user.lastSpin="";
        await user.save();
        return res.json({success:true,message:"Spin reset"});
    } catch(err){ return res.status(500).json({success:false,message:err.message}); }
});



// ============================================================
// ADMIN PRO v2 - Vercel/MongoDB compatible APIs
// ============================================================
const proTodayKey = () => new Date().toISOString().slice(0,10);
const proAdminLog = async (user, action, details="") => {
    try {
        user.adminActivity = user.adminActivity || [];
        user.adminActivity.push({ time:new Date(), action, details });
        if (user.adminActivity.length > 200) user.adminActivity = user.adminActivity.slice(-200);
        await user.save();
    } catch(e) { console.error("Admin log:", e.message); }
};


// ===========================
// KBC Lifeline Admin APIs
// ===========================
router.get("/pro/lifelines", adminAuth, async (req, res) => {
    try {
        const page = Math.max(1, Number(req.query.page || 1));
        const limit = Math.min(200, Math.max(10, Number(req.query.limit || 100)));
        const q = String(req.query.q || "").trim();
        const filter = {};
        if (q) {
            const users = await User.find({ $or: [
                { name: { $regex: q, $options: "i" } },
                { mobile: { $regex: q, $options: "i" } }
            ] }).select("_id").lean();
            filter.userId = { $in: users.map(u => u._id) };
        }
        const [items, total] = await Promise.all([
            LifelineUsage.find(filter).sort({ usedAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
            LifelineUsage.countDocuments(filter)
        ]);
        res.json({ success:true, items, total, page, limit });
    } catch(e) { res.status(500).json({success:false,message:e.message}); }
});

router.get("/pro/lifelines/user/:id", adminAuth, async (req,res) => {
    try {
        const user=await User.findById(req.params.id).select("name mobile totalQuestionsAnswered lifelines lifelineCycle").lean();
        if(!user)return res.status(404).json({success:false,message:"Student not found"});
        const usage=await LifelineUsage.find({userId:user._id}).sort({usedAt:-1}).lean();
        const counts={fiftyFifty:0,audiencePoll:0,askExpert:0,skipQuestion:0};
        usage.forEach(x=>{if(counts[x.type]!==undefined)counts[x.type]++;});
        res.json({success:true,user,counts,usage});
    } catch(e){res.status(500).json({success:false,message:e.message});}
});

// Complete question-wise answer history for a student.
// New answers come from QuizAnswerHistory; older answeredQuestionIds are used as a
// safe fallback so Admin can still see the question and correct answer.
router.get("/pro/questions/user/:id", adminAuth, async (req, res) => {
    try {
        const user = await User.findById(req.params.id).select("name mobile totalQuestionsAnswered answeredQuestionIds").lean();
        if (!user) return res.status(404).json({ success:false, message:"Student not found" });

        const history = await QuizAnswerHistory.find({ userId: user._id }).sort({ answeredAt: -1 }).lean();
        const historyIds = new Set(history.map(x => String(x.questionId)));
        const missingIds = (user.answeredQuestionIds || []).filter(id => !historyIds.has(String(id)));
        let fallback = [];
        if (missingIds.length) {
            const questions = await Question.find({ _id: { $in: missingIds } }).select("q options correct").lean();
            fallback = questions.map(q => ({
                questionId: q._id, questionText: q.q || "", options: q.options || [],
                correctIndex: Number(q.correct),
                correctAnswer: Array.isArray(q.options) ? String(q.options[Number(q.correct)] ?? "") : "",
                selectedIndex: null, selectedAnswer: "", isCorrect: null,
                answeredAt: null, legacy: true
            }));
        }

        res.json({ success:true, user, total: history.length + fallback.length, history: history.concat(fallback) });
    } catch (e) {
        res.status(500).json({ success:false, message:e.message });
    }
});

router.put("/pro/reset-lifelines/:id", adminAuth, async(req,res)=>{
    try{
        const user=await User.findById(req.params.id); if(!user)return res.status(404).json({success:false,message:"Student not found"});
        user.lifelines={fiftyFifty:true,audiencePoll:true,askExpert:true,skipQuestion:true};
        user.lifelineCycle=Math.floor(Number(user.totalQuestionsAnswered||0)/500);
        await proAdminLog(user,"RESET_LIFELINES","Admin manually reset all 4 KBC lifelines");
        await user.save();
        res.json({success:true,message:"All lifelines reset successfully",lifelines:user.lifelines,lifelineCycle:user.lifelineCycle});
    }catch(e){res.status(500).json({success:false,message:e.message});}
});

router.put("/pro/reset-lifelines-all", adminAuth, async(req,res)=>{
    try{
        const users=await User.find({isDeleted:{$ne:true}});
        const now=new Date();
        for(const user of users){
            user.lifelines={fiftyFifty:true,audiencePoll:true,askExpert:true,skipQuestion:true};
            user.lifelineCycle=Math.floor(Number(user.totalQuestionsAnswered||0)/500);
            user.adminActivity=user.adminActivity||[];
            user.adminActivity.push({time:now,action:"RESET_LIFELINES",details:"Admin reset all students' KBC lifelines"});
            await user.save();
        }
        res.json({success:true,message:`Lifelines reset for ${users.length} students`,count:users.length});
    }catch(e){res.status(500).json({success:false,message:e.message});}
});

router.get("/pro/dashboard", adminAuth, async (req,res)=>{
    try{
        const today=proTodayKey();
        const users=await User.find({}).select("-password").lean();
        const active=users.filter(u=>u.lastSeen && Date.now()-new Date(u.lastSeen).getTime()<=12000);
        const stats={
            students:users.length,
            online:active.length,
            blocked:users.filter(u=>u.isBlocked).length,
            deleted:users.filter(u=>u.isDeleted).length,
            warnings:users.reduce((n,u)=>n+Number(u.warningCount||0),0),
            questionsToday:users.reduce((n,u)=>n+(u.dailyQuestionsDate===today?Number(u.dailyQuestionsAnswered||0):0),0),
            totalQuestions:users.reduce((n,u)=>n+Number(u.totalQuestionsAnswered||0),0),
            wallet:users.reduce((n,u)=>n+Number(u.wallet||0),0),
            totalEarn:users.reduce((n,u)=>n+Number(u.totalEarn||0),0),
            spinEligible:users.filter(u=>u.dailyQuestionsDate===today && Number(u.spinCycleQuestionsAnswered ?? u.dailyQuestionsAnswered ?? 0)>=100).length
        };
        const withdrawals=[];
        users.forEach(u=>(u.withdrawRequests||[]).forEach(w=>withdrawals.push({
            userId:String(u._id),student:nmPro(u),mobile:u.mobile||"",
            amount:Number(w.amount||0),status:w.status||"Pending",
            transactionId:w.transactionId||"",date:w.date||null
        })));
        const lifelineAgg = await LifelineUsage.aggregate([{ $match:{resetByAdmin:{$ne:true}} },{ $group:{_id:"$type",count:{$sum:1}} }]);
        const lifelineStats={fiftyFifty:0,audiencePoll:0,askExpert:0,skipQuestion:0};
        lifelineAgg.forEach(x=>{if(lifelineStats[x._id]!==undefined)lifelineStats[x._id]=x.count;});
        stats.lifelineUses=lifelineStats;
        res.json({success:true,stats,users,withdrawals});
    }catch(e){res.status(500).json({success:false,message:e.message});}
});

function nmPro(u){return u.name||u.username||u.student_id||u.id||"Unknown";}

router.get("/pro/user/:id", adminAuth, async(req,res)=>{
    try{
        const u=await User.findById(req.params.id).select("-password").lean();
        if(!u)return res.status(404).json({success:false,message:"Student not found"});
        res.json({success:true,user:u});
    }catch(e){res.status(500).json({success:false,message:e.message});}
});

router.post("/pro/warning/:id", adminAuth, async(req,res)=>{
    try{
        const u=await User.findById(req.params.id);
        if(!u)return res.status(404).json({success:false,message:"Student not found"});
        const reason=String(req.body.reason||"Admin warning").slice(0,500);

        u.warningCount=Number(u.warningCount||0)+1;
        u.warningHistory=u.warningHistory||[];
        u.warningHistory.push({time:new Date(),reason});

        if(u.warningCount>=4){
            u.warningCount=0;
            u.blockCount=Number(u.blockCount||0)+1;
            u.blockAt=new Date();
            u.isBlocked=true;
            u.sessionVersion=Number(u.sessionVersion||0)+1;
            u.wallet=0;

            if(u.blockCount>=4){
                u.permanentBlocked=true;
                u.blockUntil=null;
                u.blockReason="Automatic block after 4 warnings — 4th block requires admin unblock";
                await revokeStudentSubscription(u, "Subscription deleted because account was permanently blocked.");
            }else{
                u.permanentBlocked=false;
                u.blockUntil=new Date(Date.now()+3*60*60*1000);
                u.permanentBlocked=true;
                u.blockUntil=null;
                u.blockReason=`Automatic permanent block (${u.blockCount}) — ₹200 payment required`;
            }
        }

        await proAdminLog(u,"WARNING",reason);
        await u.save();
        res.json({
            success:true,
            message:u.permanentBlocked
              ? "4th block reached — admin unblock required"
              : u.isBlocked
                ? `Student permanently blocked — ₹200 payment required`
                : `Warning ${u.warningCount}/4 added`,
            warningCount:u.warningCount,
            blockCount:Number(u.blockCount||0),
            isBlocked:!!u.isBlocked,
            permanentBlocked:!!u.permanentBlocked,
            remainingMs:u.isBlocked&&u.blockUntil?Math.max(0,new Date(u.blockUntil).getTime()-Date.now()):0
        });
    }catch(e){res.status(500).json({success:false,message:e.message});}
});

router.put("/pro/block/:id", adminAuth, async(req,res)=>{
    try{
        const u=await User.findById(req.params.id); if(!u)return res.status(404).json({success:false,message:"Student not found"});
        u.isBlocked=req.body.blocked!==false;
        u.blockReason=String(req.body.reason||"Admin action");
        u.blockAt = u.isBlocked ? new Date() : null;
        u.permanentBlocked=false;
        u.blockUntil=null;
        u.permanentBlocked=!!u.isBlocked;
        if (u.isBlocked) {
            u.wallet = 0;
            u.subscriptionStatus = "inactive";
            u.subscriptionAccess = false;
            u.subscriptionPaymentReference = "";
            u.subscriptionRequestedAt = null;
            u.subscriptionConfirmedAt = null;
            u.subscriptionConfirmedBy = null;
            u.subscriptionAdminNote = "Subscription revoked because account was blocked permanently.";
            u.sessionVersion = Number(u.sessionVersion || 0) + 1;
            await revokeStudentSubscription(u, "Subscription deleted because account was blocked permanently.");
        }
        await proAdminLog(u,u.isBlocked?"BLOCK":"UNBLOCK",u.blockReason);
        await u.save();
        res.json({success:true,blocked:u.isBlocked});
    }catch(e){res.status(500).json({success:false,message:e.message});}
});

router.put("/pro/wallet/:id", adminAuth, async(req,res)=>{
    try{
        const amount=Number(req.body.amount);
        if(!Number.isFinite(amount))return res.status(400).json({success:false,message:"Invalid amount"});
        const u=await User.findById(req.params.id); if(!u)return res.status(404).json({success:false,message:"Student not found"});
        const reason=String(req.body.reason||"Admin wallet adjustment").slice(0,500);
        u.wallet=Math.max(0,Number(u.wallet||0)+amount);
        if(amount>0)u.totalEarn=Number(u.totalEarn||0)+amount;
        u.walletTransactions=u.walletTransactions||[];
        u.walletTransactions.push({time:new Date(),type:amount>=0?"CREDIT":"DEBIT",amount,reason,adminId:String(req.user?.id||"")});
        await proAdminLog(u,"WALLET",`${amount>=0?"+":""}${amount} — ${reason}`); await u.save();
        res.json({success:true,wallet:u.wallet,totalEarn:u.totalEarn});
    }catch(e){res.status(500).json({success:false,message:e.message});}
});

router.put("/pro/reset-questions/:id", adminAuth, async(req,res)=>{
    try{
        const u=await User.findById(req.params.id);if(!u)return res.status(404).json({success:false,message:"Student not found"});
        u.dailyQuestionsAnswered=0;u.dailyQuestionsDate=proTodayKey();u.spinCycleQuestionsAnswered=0;u.answeredQuestionIds=[];await proAdminLog(u,"RESET_QUESTIONS","Question progress and answered-question history reset");await u.save();
        res.json({success:true});
    }catch(e){res.status(500).json({success:false,message:e.message});}
});

router.put("/pro/reset-spin/:id", adminAuth, async(req,res)=>{
    try{
        const u=await User.findById(req.params.id);if(!u)return res.status(404).json({success:false,message:"Student not found"});
        u.lastSpinDate="";u.lastSpin="";await proAdminLog(u,"RESET_SPIN","Spin reset");await u.save();
        res.json({success:true});
    }catch(e){res.status(500).json({success:false,message:e.message});}
});

router.get("/pro/recycle-bin", adminAuth, async(req,res)=>{
    try{
        const users=await User.find({isDeleted:true}).select("-password").sort({deletedAt:-1}).lean();
        res.json({success:true,users});
    }catch(e){res.status(500).json({success:false,message:e.message});}
});

router.delete("/pro/permanent-delete/:id", adminAuth, async(req,res)=>{
    try{
        const u=await User.findById(req.params.id);
        if(!u)return res.status(404).json({success:false,message:"Student not found"});
        if(!u.isDeleted)return res.status(400).json({success:false,message:"Student must be in Recycle Bin first"});
        await User.deleteOne({_id:req.params.id});
        res.json({success:true,message:"Student permanently deleted"});
    }catch(e){res.status(500).json({success:false,message:e.message});}
});

router.put("/pro/restore/:id", adminAuth, async(req,res)=>{
    try{
        const u=await User.findById(req.params.id);if(!u)return res.status(404).json({success:false,message:"Student not found"});
        u.isDeleted=false;u.deletedAt=null;u.deletedReason="";await u.save();res.json({success:true});
    }catch(e){res.status(500).json({success:false,message:e.message});}
});

router.put("/permanent-user/:id", adminAuth, async (req, res) => {
    try {
        const user = await User.findById(req.params.id);
        if (!user) return res.status(404).json({ success: false, message: "Student not found" });
        if (!user.isDeleted) return res.status(400).json({ success: false, message: "Student must be in Deleted Users first" });

        user.isDeleted = false;
        user.deletedAt = null;
        user.deletedReason = "";
        user.isPermanent = true;
        await user.save();

        return res.json({
            success: true,
            message: "User restored and marked as Permanent User."
        });
    } catch (err) {
        return res.status(500).json({ success: false, message: err.message });
    }
});

router.put("/pro/permanent-user/:id", adminAuth, async (req, res) => {
    try {
        const u = await User.findById(req.params.id);
        if (!u) return res.status(404).json({ success: false, message: "Student not found" });
        if (!u.isDeleted) return res.status(400).json({ success: false, message: "Student must be in Recycle Bin first" });

        u.isDeleted = false;
        u.deletedAt = null;
        u.deletedReason = "";
        u.isPermanent = true;
        await u.save();

        return res.json({ success: true, message: "User restored and marked as Permanent User." });
    } catch (e) {
        return res.status(500).json({ success: false, message: e.message });
    }
});

router.get("/pro/block-alerts", adminAuth, async(req,res)=>{
    try {
        const sinceMs = Math.max(0, Number(req.query.since || (Date.now() - 24 * 60 * 60 * 1000)));
        const users = await User.find({
            isDeleted: { $ne: true },
            isBlocked: true,
            blockAt: { $gte: new Date(sinceMs) }
        }).select("name mobile blockReason blockAt permanentBlocked subscriptionAccess").sort({ blockAt: -1 }).limit(50).lean();
        return res.json({ success:true, alerts: users.map(u => ({
            id: String(u._id), name: nmPro(u), mobile: u.mobile || "",
            reason: u.blockReason || "Student blocked", blockAt: u.blockAt,
            permanentBlocked: !!u.permanentBlocked, accessRemoved: u.subscriptionAccess !== true
        })) });
    } catch (e) {
        return res.status(500).json({ success:false, message:e.message });
    }
});

router.get("/pro/blocked-students", adminAuth, async(req,res)=>{
    try{
        const now = new Date();
        const users = await User.find({
            isDeleted: { $ne: true },
            isBlocked: true
        }).select("-password").lean();

        const active = [];
        const expiredIds = [];

        for (const u of users) {
            const isPermanent = !!u.permanentBlocked;
            let until = u.blockUntil ? new Date(u.blockUntil) : null;

            // Permanent blocks NEVER get a timer. They stay visible until Admin
            // explicitly unblocks the student.
            if (isPermanent) {
                active.push({
                    id: String(u._id),
                    name: nmPro(u),
                    mobile: u.mobile || "",
                    blockReason: u.blockReason || "",
                    permanentBlocked: true,
                    blockAt: u.blockAt || u.updatedAt || null,
                    blockUntil: null,
                    blockUntilMs: 0
                });
                continue;
            }

            // Legacy non-permanent blocked records are upgraded to permanent blocks.
            await User.updateOne(
                { _id: u._id, isBlocked: true },
                { $set: { permanentBlocked: true, blockUntil: null } }
            );
            active.push({
                id: String(u._id),
                name: nmPro(u),
                mobile: u.mobile || "",
                blockReason: u.blockReason || "",
                permanentBlocked: true,
                blockAt: u.blockAt || u.updatedAt || null,
                blockUntil: null,
                blockUntilMs: 0
            });
        }

        // No timed-block expiry cleanup: blocked students remain blocked until payment approval/admin action.


        res.json({ success:true, users:active });
    }catch(e){
        res.status(500).json({success:false,message:e.message});
    }
});

router.get("/pro/reports", adminAuth, async(req,res)=>{
    try{
        const users=await User.find({}).select("-password").lean();
        const report=users.map(u=>({
            name:nmPro(u),id:String(u._id),mobile:u.mobile||"",
            wallet:Number(u.wallet||0),totalEarn:Number(u.totalEarn||0),
            todayQuestions:u.dailyQuestionsDate===proTodayKey()?Number(u.dailyQuestionsAnswered||0):0,
            totalQuestions:Number(u.totalQuestionsAnswered||0),
            warnings:Number(u.warningCount||0),blocked:!!u.isBlocked,
            lastSeen:u.lastSeen||null
        }));
        res.json({success:true,report});
    }catch(e){res.status(500).json({success:false,message:e.message});}
});


// ================= BOOK GLOBAL OPEN/CLOSE CONTROL =================
router.get("/book-global-status", adminAuth, async (req, res) => {
    try {
        const admin = await Admin.findOne().select("bookGloballyClosed").lean();
        res.json({ success: true, bookGloballyClosed: !!admin?.bookGloballyClosed });
    } catch (err) { res.status(500).json({ success:false, message:err.message }); }
});

router.put("/book-global-status", adminAuth, async (req, res) => {
    try {
        const closed = !!req.body?.bookGloballyClosed;
        const admin = await Admin.findOneAndUpdate({}, { $set: { bookGloballyClosed: closed } }, { new:true });
        if (!admin) return res.status(404).json({ success:false, message:"Admin account not found" });
        res.json({ success:true, bookGloballyClosed: !!admin.bookGloballyClosed, message: closed ? "Book closed for all students." : "Book opened for approved students." });
    } catch (err) { res.status(500).json({ success:false, message:err.message }); }
});


// ================= ACTIVITY QUIZ REWARD SETTINGS =================
const ACTIVITY_REWARD_DEFAULTS = { arrange:0.10, correction:0.15, translate:0.15, word:0.05, fill:0.10, listening:0.15, reading:0.15, speaking:0.50 };
const ACTIVITY_LABELS = { arrange:"Arrange Sentence", correction:"Fix the Sentence", translate:"Translate to English", word:"Word Builder", fill:"Fill in the Blank", listening:"Listen & Type", reading:"Reading Challenge", speaking:"Speak & Earn" };
function normalizeActivityReward(saved, key, fallback) {
    const value = saved?.[key];
    // Backward compatibility: older settings stored a single numeric reward.
    if (value && typeof value === "object") {
        const correct = Number(value.correct);
        const wrong = Number(value.wrong);
        return { correct: Number.isFinite(correct) && correct >= 0 ? correct : fallback, wrong: Number.isFinite(wrong) && wrong >= 0 ? wrong : fallback };
    }
    const old = Number(value);
    const amount = value !== undefined && Number.isFinite(old) && old >= 0 ? old : fallback;
    return { correct: amount, wrong: amount };
}
router.get("/activity-rewards", adminAuth, async (req, res) => {
    try {
        const admin = await Admin.findOne().select("activityRewards").lean();
        const saved = admin?.activityRewards && typeof admin.activityRewards === "object" ? admin.activityRewards : {};
        const rewards = Object.fromEntries(Object.entries(ACTIVITY_REWARD_DEFAULTS).map(([k,v]) => [k, normalizeActivityReward(saved, k, v)]));
        res.set("Cache-Control", "no-store");
        res.json({ success:true, rewards, activities: ACTIVITY_LABELS });
    } catch (e) { res.status(500).json({success:false,message:e.message}); }
});
router.put("/activity-rewards", adminAuth, async (req, res) => {
    try {
        const raw = req.body?.rewards;
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) return res.status(400).json({success:false,message:"દરેક activity માટે સાચા અને ખોટા જવાબની રકમ આપો."});
        const rewards = {};
        for (const [key, fallback] of Object.entries(ACTIVITY_REWARD_DEFAULTS)) {
            const entry = raw[key];
            const correct = Number(typeof entry === "object" && entry !== null ? entry.correct : entry);
            const wrong = Number(typeof entry === "object" && entry !== null ? entry.wrong : entry);
            for (const [kind, n] of [["correct", correct], ["wrong", wrong]]) {
                if (!Number.isFinite(n) || n < 0 || n > 100000 || Math.round(n*100)!==n*100) return res.status(400).json({success:false,message:`${key} (${kind}): ₹0 થી ₹100000 વચ્ચેનો amount, વધુમાં વધુ 2 decimal સુધી આપો.`});
            }
            rewards[key] = { correct, wrong };
        }
        let admin = await Admin.findOne();
        if (!admin) return res.status(404).json({success:false,message:"Admin settings not found."});
        admin.activityRewards = rewards; await admin.save();
        res.json({success:true,rewards,message:"Correct and wrong answer activity prizes saved."});
    } catch (e) { res.status(500).json({success:false,message:e.message}); }
});

// ================= QUESTION BANK PRIZE SETTINGS =================
router.get("/question-prizes", adminAuth, async (req, res) => {
    try {
        const admin = await Admin.findOne().select("questionCorrectReward questionWrongPenalty").lean();
        res.set("Cache-Control", "no-store");
        res.json({ success:true, correct:Number.isFinite(Number(admin?.questionCorrectReward)) ? Number(admin.questionCorrectReward) : 0.50, wrong:Number.isFinite(Number(admin?.questionWrongPenalty)) ? Number(admin.questionWrongPenalty) : 0.30 });
    } catch(e) { res.status(500).json({success:false,message:e.message}); }
});
router.put("/question-prizes", adminAuth, async (req, res) => {
    try {
        const correct=Number(req.body?.correct), wrong=Number(req.body?.wrong);
        for (const [label,n] of [["correct",correct],["wrong",wrong]]) if(!Number.isFinite(n)||n<0||n>100000||Math.round(n*100)!==n*100) return res.status(400).json({success:false,message:`${label}: ₹0 થી ₹100000 વચ્ચે, વધુમાં વધુ 2 decimal સુધી આપો.`});
        const admin=await Admin.findOne(); if(!admin) return res.status(404).json({success:false,message:"Admin settings not found."});
        admin.questionCorrectReward=correct; admin.questionWrongPenalty=wrong; await admin.save();
        res.json({success:true,correct,wrong,message:"Question Bank prizes saved."});
    } catch(e) { res.status(500).json({success:false,message:e.message}); }
});

// ================= SPIN PRIZE SETTINGS =================
router.get("/spin-prizes", adminAuth, async (req, res) => {
    try {
        const admin = await Admin.findOne().select("spinPrizes").lean();
        res.set("Cache-Control", "no-store");
        res.json({ success: true, prizes: Array.isArray(admin?.spinPrizes) && admin.spinPrizes.length ? admin.spinPrizes : [1,2,3,4,5,6,7,8,9,10] });
    } catch (err) { res.status(500).json({ success:false, message:err.message }); }
});
router.put("/spin-prizes", adminAuth, async (req, res) => {
    try {
        const raw = req.body?.prizes;
        if (!Array.isArray(raw) || raw.length < 2 || raw.length > 30) {
            return res.status(400).json({ success:false, message:"2 થી 30 prize amounts આપો." });
        }
        const prizes = raw.map(Number);
        if (prizes.some(n => !Number.isFinite(n) || n < 0 || n > 100000 || Math.round(n*100)!==n*100)) {
            return res.status(400).json({ success:false, message:"દરેક prize ₹0 થી ₹100000 વચ્ચે અને વધુમાં વધુ 2 decimal સુધી હોવો જોઈએ." });
        }
        let admin = await Admin.findOne();
        if (!admin) return res.status(404).json({ success:false, message:"Admin record not found" });
        admin.spinPrizes = prizes;
        await admin.save();
        res.json({ success:true, prizes:admin.spinPrizes, message:"Spin prizes updated." });
    } catch (err) { res.status(500).json({ success:false, message:err.message }); }
});

// ================= PHYSICAL TABLET ORDERS =================
router.get("/tablet-purchases", adminAuth, async (req,res)=>{
  try{const users=await User.find({isDeleted:{$ne:true},"tabletPurchase.status":{$in:["pending","approved","rejected"]}}).select("name mobile tabletPurchase.status tabletPurchase.price tabletPurchase.paymentReference tabletPurchase.paymentMethod tabletPurchase.paymentScreenshotName tabletPurchase.shippingAddress tabletPurchase.requestedAt tabletPurchase.approvedAt tabletPurchase.finalDeliveryDate tabletPurchase.adminNote tabletPurchase.access tabletPurchase.deliveryStep tabletPurchase.deliveryStatus tabletPurchase.deliveryNote tabletPurchase.deliveryReason tabletPurchase.deliveryUpdatedAt tabletPurchase.deliveryUpdates").sort({"tabletPurchase.requestedAt":-1}).lean();res.set("Cache-Control","no-store");res.json({success:true,users});}
  catch(err){res.status(500).json({success:false,message:err.message});}
});
router.get("/tablet-purchase/:id/document", adminAuth, async (req,res)=>{
  try{const type=String(req.query.type||"");const fields={paymentScreenshot:"tabletPurchase.paymentScreenshot",studentPhoto:"tabletPurchase.studentPhoto",studentMarksheet:"tabletPurchase.studentMarksheet"};if(!fields[type])return res.status(400).json({success:false,message:"Invalid document type."});const user=await User.findById(req.params.id).select(fields[type]).lean();if(!user)return res.status(404).json({success:false,message:"Student not found."});const value=type==="paymentScreenshot"?user.tabletPurchase?.paymentScreenshot:type==="studentPhoto"?user.tabletPurchase?.studentPhoto:user.tabletPurchase?.studentMarksheet;if(!value)return res.status(404).json({success:false,message:"Document not found."});res.set("Cache-Control","no-store");res.json({success:true,document:value});}
  catch(err){res.status(500).json({success:false,message:err.message});}
});
router.put("/tablet-purchase/:id/approve", adminAuth, async (req,res)=>{
  try{
    const rawDate=String(req.body?.finalDeliveryDate||"").trim();
    if(!/^\d{4}-\d{2}-\d{2}$/.test(rawDate)) return res.status(400).json({success:false,message:"Please provide the final delivery date (YYYY-MM-DD)."});
    const deliveryDate=new Date(rawDate+"T12:00:00.000Z");
    if(Number.isNaN(deliveryDate.getTime()) || deliveryDate.toISOString().slice(0,10)!==rawDate) return res.status(400).json({success:false,message:"Invalid final delivery date."});
    const user=await User.findById(req.params.id);
    if(!user)return res.status(404).json({success:false,message:"Student not found"});
    if(!user.tabletPurchase||user.tabletPurchase.status!=="pending")return res.status(400).json({success:false,message:"No pending tablet order."});
    user.tabletPurchase.status="approved";user.tabletPurchase.price=4999;user.tabletPurchase.approvedAt=new Date();user.tabletPurchase.finalDeliveryDate=deliveryDate;
    user.tabletPurchase.adminNote=String(req.body?.adminNote||"Order verified and approved.").trim();
    await user.save();res.json({success:true,message:"Tablet order approved with final delivery date.",finalDeliveryDate:rawDate});
  }catch(err){res.status(500).json({success:false,message:err.message});}
});
router.put("/tablet-purchase/:id/delivery-date", adminAuth, async (req,res)=>{
  try{
    const rawDate=String(req.body?.finalDeliveryDate||"").trim();
    if(!/^\d{4}-\d{2}-\d{2}$/.test(rawDate)) return res.status(400).json({success:false,message:"Please provide the delivery date (YYYY-MM-DD)."});
    const deliveryDate=new Date(rawDate+"T12:00:00.000Z");
    if(Number.isNaN(deliveryDate.getTime()) || deliveryDate.toISOString().slice(0,10)!==rawDate) return res.status(400).json({success:false,message:"Invalid delivery date."});
    const user=await User.findById(req.params.id);
    if(!user)return res.status(404).json({success:false,message:"Student not found"});
    const order=user.tabletPurchase;
    if(!order || order.status!=="approved")return res.status(400).json({success:false,message:"Only approved tablet orders can have their delivery date changed."});
    const oldDate=order.finalDeliveryDate ? new Date(order.finalDeliveryDate).toISOString().slice(0,10) : "Not set";
    if(oldDate===rawDate)return res.json({success:true,message:"Delivery date is unchanged.",finalDeliveryDate:rawDate});
    order.finalDeliveryDate=deliveryDate;
    const now=new Date();
    order.deliveryUpdates=order.deliveryUpdates||[];
    order.deliveryUpdates.push({step:Number(order.deliveryStep||1),status:String(order.deliveryStatus||"Order Approved"),note:`Expected delivery date changed from ${oldDate} to ${rawDate}.`,reason:"",updatedAt:now});
    order.deliveryUpdatedAt=now;
    await user.save();
    res.json({success:true,message:"Expected delivery date updated. Student can see the new date.",finalDeliveryDate:rawDate});
  }catch(err){res.status(500).json({success:false,message:err.message});}
});
router.put("/tablet-purchase/:id/delivery", adminAuth, async (req,res)=>{
  try{
    const user=await User.findById(req.params.id);
    if(!user)return res.status(404).json({success:false,message:"Student not found"});
    const order=user.tabletPurchase;
    if(!order || !["approved"].includes(order.status))return res.status(400).json({success:false,message:"Only approved tablet orders can be updated."});
    const step=Number(req.body?.step);
    const stages=["Order Approved","Processing","In Transit","Out for Delivery","Delivered"];
    if(!Number.isInteger(step) || step<1 || step>5)return res.status(400).json({success:false,message:"Select a valid delivery step."});
    const note=String(req.body?.note||"").trim().slice(0,500);
    const reason=String(req.body?.reason||"").trim().slice(0,500);
    const failed=Boolean(req.body?.failed);
    if(failed && reason.length<3)return res.status(400).json({success:false,message:"Please enter the reason for delivery failure."});
    if(failed && step===5)return res.status(400).json({success:false,message:"A delivered order cannot be marked as failed."});
    const now=new Date();
    order.deliveryStep=step;
    order.deliveryStatus=failed?"Delivery Failed":stages[step-1];
    order.deliveryNote=note;
    order.deliveryReason=failed?reason:"";
    order.deliveryUpdatedAt=now;
    order.deliveryUpdates=order.deliveryUpdates||[];
    order.deliveryUpdates.push({step,status:order.deliveryStatus,note,reason:failed?reason:"",updatedAt:now});
    await user.save();
    res.json({success:true,message:"Delivery status updated. Student can now see this update.",deliveryStatus:order.deliveryStatus});
  }catch(err){res.status(500).json({success:false,message:err.message});}
});

router.put("/tablet-purchase/:id/cancel", adminAuth, async (req,res)=>{
  try{
    const user=await User.findById(req.params.id);
    if(!user)return res.status(404).json({success:false,message:"Student not found"});
    const order=user.tabletPurchase;
    if(!order || !["pending","approved"].includes(order.status))return res.status(400).json({success:false,message:"Only pending or approved orders can be cancelled."});
    if(order.paymentMethod==="WALLET" && order.status!=="cancelled"){
      const refund=Number(order.price||4999);
      user.wallet=Math.round((Number(user.wallet||0)+refund)*100)/100;
      user.walletTransactions=user.walletTransactions||[];
      user.walletTransactions.push({time:new Date(),type:"CREDIT",amount:refund,reason:"Tablet order cancelled by admin — wallet refund",adminId:"SYSTEM"});
    }
    order.status="cancelled"; order.cancelledAt=new Date(); order.adminNote=String(req.body?.adminNote||"Order cancelled by admin.").trim();
    await user.save();res.json({success:true,message:order.paymentMethod==="WALLET"?"Order cancelled and wallet payment refunded.":"Order cancelled. UPI refund must be handled separately."});
  }catch(err){res.status(500).json({success:false,message:err.message});}
});
router.delete("/tablet-purchase/:id", adminAuth, async (req,res)=>{
  try{
    const user=await User.findById(req.params.id);
    if(!user)return res.status(404).json({success:false,message:"Student not found"});
    const order=user.tabletPurchase;
    if(!order || !["pending","approved","rejected"].includes(order.status)) return res.status(404).json({success:false,message:"Tablet request not found."});
    // Wallet-funded requests are refunded when the admin deletes the order.
    if(order.paymentMethod==="WALLET"){
      const refund=Number(order.price||4999);
      user.wallet=Math.round((Number(user.wallet||0)+refund)*100)/100;
      user.walletTransactions=user.walletTransactions||[];
      user.walletTransactions.push({time:new Date(),type:"CREDIT",amount:refund,reason:"Tablet order deleted by admin — wallet refund",adminId:"SYSTEM"});
    }
    user.tabletPurchase={status:"none",price:4999,paymentReference:"",paymentMethod:"",paymentScreenshot:"",paymentScreenshotName:"",studentPhoto:"",studentMarksheet:"",shippingAddress:"",requestedAt:null,approvedAt:null,finalDeliveryDate:null,adminNote:""};
    await user.save();res.json({success:true,message:order.paymentMethod==="WALLET"?"Tablet request deleted and wallet payment refunded.":"Tablet request deleted."});
  }catch(err){res.status(500).json({success:false,message:err.message});}
});
router.put("/tablet-purchase/:id/reject", adminAuth, async (req,res)=>{
  try{const user=await User.findById(req.params.id);if(!user)return res.status(404).json({success:false,message:"Student not found"});if(user.tabletPurchase?.paymentMethod==="WALLET")return res.status(400).json({success:false,message:"Wallet-paid order cannot be rejected here. Refund the wallet amount manually before changing its status."});user.tabletPurchase.status="rejected";user.tabletPurchase.adminNote=String(req.body?.adminNote||"Payment could not be verified.").trim();await user.save();res.json({success:true,message:"Tablet order rejected."});}
  catch(err){res.status(500).json({success:false,message:err.message});}
});


// ================= PHYSICAL LAPTOP ORDERS =================
// ================= PHYSICAL TABLET ORDERS =================
router.get("/laptop-purchases", adminAuth, async (req,res)=>{
  try{const users=await User.find({isDeleted:{$ne:true},"laptopPurchase.status":{$in:["pending","approved","rejected"]}}).select("name mobile laptopPurchase.status laptopPurchase.price laptopPurchase.paymentReference laptopPurchase.paymentMethod laptopPurchase.paymentScreenshotName laptopPurchase.shippingAddress laptopPurchase.requestedAt laptopPurchase.approvedAt laptopPurchase.finalDeliveryDate laptopPurchase.adminNote laptopPurchase.access laptopPurchase.deliveryStep laptopPurchase.deliveryStatus laptopPurchase.deliveryNote laptopPurchase.deliveryReason laptopPurchase.deliveryUpdatedAt laptopPurchase.deliveryUpdates").sort({"laptopPurchase.requestedAt":-1}).lean();res.set("Cache-Control","no-store");res.json({success:true,users});}
  catch(err){res.status(500).json({success:false,message:err.message});}
});
router.get("/laptop-purchase/:id/document", adminAuth, async (req,res)=>{
  try{const type=String(req.query.type||"");const fields={paymentScreenshot:"laptopPurchase.paymentScreenshot",studentPhoto:"laptopPurchase.studentPhoto",studentMarksheet:"laptopPurchase.studentMarksheet"};if(!fields[type])return res.status(400).json({success:false,message:"Invalid document type."});const user=await User.findById(req.params.id).select(fields[type]).lean();if(!user)return res.status(404).json({success:false,message:"Student not found."});const value=type==="paymentScreenshot"?user.laptopPurchase?.paymentScreenshot:type==="studentPhoto"?user.laptopPurchase?.studentPhoto:user.laptopPurchase?.studentMarksheet;if(!value)return res.status(404).json({success:false,message:"Document not found."});res.set("Cache-Control","no-store");res.json({success:true,document:value});}
  catch(err){res.status(500).json({success:false,message:err.message});}
});
router.put("/laptop-purchase/:id/approve", adminAuth, async (req,res)=>{
  try{
    const rawDate=String(req.body?.finalDeliveryDate||"").trim();
    if(!/^\d{4}-\d{2}-\d{2}$/.test(rawDate)) return res.status(400).json({success:false,message:"Please provide the final delivery date (YYYY-MM-DD)."});
    const deliveryDate=new Date(rawDate+"T12:00:00.000Z");
    if(Number.isNaN(deliveryDate.getTime()) || deliveryDate.toISOString().slice(0,10)!==rawDate) return res.status(400).json({success:false,message:"Invalid final delivery date."});
    const user=await User.findById(req.params.id);
    if(!user)return res.status(404).json({success:false,message:"Student not found"});
    if(!user.laptopPurchase||user.laptopPurchase.status!=="pending")return res.status(400).json({success:false,message:"No pending laptop order."});
    user.laptopPurchase.status="approved";user.laptopPurchase.price=65000;user.laptopPurchase.approvedAt=new Date();user.laptopPurchase.finalDeliveryDate=deliveryDate;
    user.laptopPurchase.adminNote=String(req.body?.adminNote||"Order verified and approved.").trim();
    await user.save();res.json({success:true,message:"Laptop order approved with final delivery date.",finalDeliveryDate:rawDate});
  }catch(err){res.status(500).json({success:false,message:err.message});}
});
router.put("/laptop-purchase/:id/delivery-date", adminAuth, async (req,res)=>{
  try{
    const rawDate=String(req.body?.finalDeliveryDate||"").trim();
    if(!/^\d{4}-\d{2}-\d{2}$/.test(rawDate)) return res.status(400).json({success:false,message:"Please provide the delivery date (YYYY-MM-DD)."});
    const deliveryDate=new Date(rawDate+"T12:00:00.000Z");
    if(Number.isNaN(deliveryDate.getTime()) || deliveryDate.toISOString().slice(0,10)!==rawDate) return res.status(400).json({success:false,message:"Invalid delivery date."});
    const user=await User.findById(req.params.id);
    if(!user)return res.status(404).json({success:false,message:"Student not found"});
    const order=user.laptopPurchase;
    if(!order || order.status!=="approved")return res.status(400).json({success:false,message:"Only approved laptop orders can have their delivery date changed."});
    const oldDate=order.finalDeliveryDate ? new Date(order.finalDeliveryDate).toISOString().slice(0,10) : "Not set";
    if(oldDate===rawDate)return res.json({success:true,message:"Delivery date is unchanged.",finalDeliveryDate:rawDate});
    order.finalDeliveryDate=deliveryDate;
    const now=new Date();
    order.deliveryUpdates=order.deliveryUpdates||[];
    order.deliveryUpdates.push({step:Number(order.deliveryStep||1),status:String(order.deliveryStatus||"Order Approved"),note:`Expected delivery date changed from ${oldDate} to ${rawDate}.`,reason:"",updatedAt:now});
    order.deliveryUpdatedAt=now;
    await user.save();
    res.json({success:true,message:"Expected delivery date updated. Student can see the new date.",finalDeliveryDate:rawDate});
  }catch(err){res.status(500).json({success:false,message:err.message});}
});
router.put("/laptop-purchase/:id/delivery", adminAuth, async (req,res)=>{
  try{
    const user=await User.findById(req.params.id);
    if(!user)return res.status(404).json({success:false,message:"Student not found"});
    const order=user.laptopPurchase;
    if(!order || !["approved"].includes(order.status))return res.status(400).json({success:false,message:"Only approved laptop orders can be updated."});
    const step=Number(req.body?.step);
    const stages=["Order Approved","Processing","In Transit","Out for Delivery","Delivered"];
    if(!Number.isInteger(step) || step<1 || step>5)return res.status(400).json({success:false,message:"Select a valid delivery step."});
    const note=String(req.body?.note||"").trim().slice(0,500);
    const reason=String(req.body?.reason||"").trim().slice(0,500);
    const failed=Boolean(req.body?.failed);
    if(failed && reason.length<3)return res.status(400).json({success:false,message:"Please enter the reason for delivery failure."});
    if(failed && step===5)return res.status(400).json({success:false,message:"A delivered order cannot be marked as failed."});
    const now=new Date();
    order.deliveryStep=step;
    order.deliveryStatus=failed?"Delivery Failed":stages[step-1];
    order.deliveryNote=note;
    order.deliveryReason=failed?reason:"";
    order.deliveryUpdatedAt=now;
    order.deliveryUpdates=order.deliveryUpdates||[];
    order.deliveryUpdates.push({step,status:order.deliveryStatus,note,reason:failed?reason:"",updatedAt:now});
    await user.save();
    res.json({success:true,message:"Delivery status updated. Student can now see this update.",deliveryStatus:order.deliveryStatus});
  }catch(err){res.status(500).json({success:false,message:err.message});}
});

router.put("/laptop-purchase/:id/cancel", adminAuth, async (req,res)=>{
  try{
    const user=await User.findById(req.params.id);
    if(!user)return res.status(404).json({success:false,message:"Student not found"});
    const order=user.laptopPurchase;
    if(!order || !["pending","approved"].includes(order.status))return res.status(400).json({success:false,message:"Only pending or approved orders can be cancelled."});
    if(order.paymentMethod==="WALLET" && order.status!=="cancelled"){
      const refund=Number(order.price||65000);
      user.wallet=Math.round((Number(user.wallet||0)+refund)*100)/100;
      user.walletTransactions=user.walletTransactions||[];
      user.walletTransactions.push({time:new Date(),type:"CREDIT",amount:refund,reason:"Laptop order cancelled by admin — wallet refund",adminId:"SYSTEM"});
    }
    order.status="cancelled"; order.cancelledAt=new Date(); order.adminNote=String(req.body?.adminNote||"Order cancelled by admin.").trim();
    await user.save();res.json({success:true,message:order.paymentMethod==="WALLET"?"Order cancelled and wallet payment refunded.":"Order cancelled. UPI refund must be handled separately."});
  }catch(err){res.status(500).json({success:false,message:err.message});}
});
router.delete("/laptop-purchase/:id", adminAuth, async (req,res)=>{
  try{
    const user=await User.findById(req.params.id);
    if(!user)return res.status(404).json({success:false,message:"Student not found"});
    const order=user.laptopPurchase;
    if(!order || !["pending","approved","rejected"].includes(order.status)) return res.status(404).json({success:false,message:"Laptop request not found."});
    // Wallet-funded requests are refunded when the admin deletes the order.
    if(order.paymentMethod==="WALLET"){
      const refund=Number(order.price||65000);
      user.wallet=Math.round((Number(user.wallet||0)+refund)*100)/100;
      user.walletTransactions=user.walletTransactions||[];
      user.walletTransactions.push({time:new Date(),type:"CREDIT",amount:refund,reason:"Laptop order deleted by admin — wallet refund",adminId:"SYSTEM"});
    }
    user.laptopPurchase={status:"none",price:65000,paymentReference:"",paymentMethod:"",paymentScreenshot:"",paymentScreenshotName:"",studentPhoto:"",studentMarksheet:"",shippingAddress:"",requestedAt:null,approvedAt:null,finalDeliveryDate:null,adminNote:""};
    await user.save();res.json({success:true,message:order.paymentMethod==="WALLET"?"Laptop request deleted and wallet payment refunded.":"Laptop request deleted."});
  }catch(err){res.status(500).json({success:false,message:err.message});}
});
router.put("/laptop-purchase/:id/reject", adminAuth, async (req,res)=>{
  try{const user=await User.findById(req.params.id);if(!user)return res.status(404).json({success:false,message:"Student not found"});if(user.laptopPurchase?.paymentMethod==="WALLET")return res.status(400).json({success:false,message:"Wallet-paid order cannot be rejected here. Refund the wallet amount manually before changing its status."});user.laptopPurchase.status="rejected";user.laptopPurchase.adminNote=String(req.body?.adminNote||"Payment could not be verified.").trim();await user.save();res.json({success:true,message:"Laptop order rejected."});}
  catch(err){res.status(500).json({success:false,message:err.message});}
});

// ================= BOOK PURCHASE MANAGEMENT =================
router.get("/book-purchase/:id/payment-proof", adminAuth, async (req,res)=>{
    try{const user=await User.findById(req.params.id).select("bookPurchase.paymentScreenshot").lean();if(!user)return res.status(404).json({success:false,message:"Student not found."});const value=user.bookPurchase?.paymentScreenshot;if(!value)return res.status(404).json({success:false,message:"Payment screenshot not found."});res.set("Cache-Control","no-store");res.json({success:true,document:value});}
    catch(err){res.status(500).json({success:false,message:err.message});}
});
router.get("/book-purchases", adminAuth, async (req, res) => {
    try {
        const users = await User.find({
            isDeleted: { $ne: true },
            "bookPurchase.status": { $in: ["pending", "approved", "rejected"] }
        }).select("name mobile bookPurchase.status bookPurchase.price bookPurchase.paymentReference bookPurchase.paymentMethod bookPurchase.paymentScreenshotName bookPurchase.requestedAt bookPurchase.approvedAt bookPurchase.adminNote bookPurchase.access bookWatermarkRemoved subscriptionStatus subscriptionAccess").sort({ "bookPurchase.requestedAt": -1 }).lean();
        res.set("Cache-Control", "no-store");
        res.json({ success: true, users });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

router.put("/book-purchase/:id/approve", adminAuth, async (req, res) => {
    try {
        const user = await User.findById(req.params.id);
        if (!user) return res.status(404).json({ success: false, message: "Student not found" });
        user.bookPurchase = user.bookPurchase || {};
        user.bookPurchase.status = "approved";
        user.bookPurchase.price = 499;
        user.bookPurchase.approvedAt = new Date();
        user.bookPurchase.adminNote = String(req.body?.adminNote || "Payment verified").trim();
        user.bookPurchase.access = true;
        await user.save();
        res.json({ success: true, message: "Book access approved." });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

router.put("/book-purchase/:id/reject", adminAuth, async (req, res) => {
    try {
        const user = await User.findById(req.params.id);
        if (!user) return res.status(404).json({ success: false, message: "Student not found" });
        user.bookPurchase = user.bookPurchase || {};
        user.bookPurchase.status = "rejected";
        user.bookPurchase.adminNote = String(req.body?.adminNote || "Payment could not be verified").trim();
        user.bookPurchase.access = false;
        await user.save();
        res.json({ success: true, message: "Book request rejected." });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// Admin: per-student book access control
router.put("/book-purchase/:id/access", adminAuth, async (req, res) => {
    try {
        const user = await User.findById(req.params.id);
        if (!user) return res.status(404).json({ success:false, message:"Student not found" });
        if (!user.bookPurchase || !["pending","approved","rejected"].includes(user.bookPurchase.status)) {
            return res.status(400).json({ success:false, message:"This student has not purchased/requested the book." });
        }
        const access = !!req.body?.access;
        user.bookPurchase.access = access;
        if (access) {
            user.bookPurchase.status = "approved";
            user.bookPurchase.approvedAt = new Date();
            user.bookPurchase.adminNote = "Book access granted by admin.";
        } else {
            user.bookPurchase.adminNote = "Book access disabled by admin.";
        }
        await user.save();
        res.json({ success:true, access, message: access ? "Book access granted." : "Book access removed." });
    } catch (err) { res.status(500).json({ success:false, message:err.message }); }
});


// Admin: remove or restore the book demo/suspended watermark for one student.
router.put("/user/:id/book-watermark", adminAuth, async (req, res) => {
    try {
        const user = await User.findById(req.params.id);
        if (!user) return res.status(404).json({ success:false, message:"Student not found" });
        // Watermarks are opt-in per account and may contain admin-authored text.
        if (typeof req.body?.enabled === "boolean") user.customWatermarkEnabled = req.body.enabled;
        if (typeof req.body?.text === "string") user.customWatermarkText = req.body.text.trim().slice(0, 160);
        // Backward compatibility for older admin clients.
        if (typeof req.body?.removed === "boolean") user.customWatermarkEnabled = !req.body.removed;
        await user.save();
        res.set("Cache-Control", "no-store");
        res.json({ success:true, enabled:user.customWatermarkEnabled, text:user.customWatermarkText, message:user.customWatermarkEnabled ? "Custom watermark enabled for this student." : "Watermark disabled for this student." });
    } catch (err) { res.status(500).json({ success:false, message:err.message }); }
});

// Admin: delete a student's book purchase/request record
router.delete("/book-purchase/:id", adminAuth, async (req, res) => {
    try {
        const user = await User.findById(req.params.id);
        if (!user) return res.status(404).json({ success:false, message:"Student not found" });
        if (!user.bookPurchase || !["pending","approved","rejected"].includes(user.bookPurchase.status)) {
            return res.status(400).json({ success:false, message:"No book request found for this student." });
        }
        user.bookPurchase = { status:"none", price:499, paymentReference:"", paymentMethod:"", paymentScreenshot:"", paymentScreenshotName:"", requestedAt:null, approvedAt:null, adminNote:"", access:false };
        await user.save();
        res.json({ success:true, message:"Student book request deleted successfully." });
    } catch (err) { res.status(500).json({ success:false, message:err.message }); }
});

// Product price and stock manager: Admin controls the status visible to students.
router.get('/product-prices', adminAuth, async (req,res)=>{try{let doc=await ProductPrice.findOne();if(!doc){doc=await ProductPrice.create({products:[{key:'book',name:'Book',price:499,status:'available',active:true},{key:'tablet',name:'Tablet',price:4999,status:'available',active:true},{key:'laptop',name:'Laptop',price:65000,status:'available',active:true}]});}res.set('Cache-Control','no-store');res.json({success:true,products:doc.products});}catch(e){res.status(500).json({success:false,message:e.message});}});
router.put('/product-prices', adminAuth, async (req,res)=>{try{const products=req.body.products;if(!Array.isArray(products)||products.length>100)return res.status(400).json({success:false,message:'Invalid product list'});const cleaned=products.map(p=>({key:String(p.key||'').trim().toLowerCase().replace(/[^a-z0-9_-]/g,'').slice(0,40),name:String(p.name||'').trim().slice(0,100),price:Number(p.price),image:String(p.image||'').slice(0,1000),imageData:String(p.imageData||'').slice(0,5500000),status:['available','coming-soon','out-of-stock'].includes(p.status)?p.status:'available',active:p.active!==false}));if(cleaned.some(p=>!p.key||!p.name||!Number.isFinite(p.price)||p.price<0)||new Set(cleaned.map(p=>p.key)).size!==cleaned.length)return res.status(400).json({success:false,message:'Products need unique keys, names and valid prices'});let doc=await ProductPrice.findOne();if(!doc)doc=new ProductPrice();doc.products=cleaned;await doc.save();invalidatePublicProductCache();res.set('Cache-Control','no-store');res.json({success:true,products:doc.products});}catch(e){res.status(500).json({success:false,message:e.message});}});
// Small process-local cache + request coalescing for the public product catalog.
// TTL is intentionally short and writes invalidate it immediately.
let publicProductCache = { expiresAt: 0, value: null, pending: null };
function invalidatePublicProductCache(){ publicProductCache.expiresAt=0; publicProductCache.value=null; publicProductCache.pending=null; }
router.get('/public-product-prices',async(req,res)=>{try{
  res.set('Cache-Control','public, max-age=3, stale-while-revalidate=10');
  const now=Date.now();
  if(publicProductCache.value && publicProductCache.expiresAt>now) return res.json(publicProductCache.value);
  if(!publicProductCache.pending) publicProductCache.pending=ProductPrice.findOne().lean().then(doc=>({success:true,products:doc?.products||[{key:'book',name:'Book',price:499,status:'available',active:true},{key:'tablet',name:'Tablet',price:4999,status:'available',active:true},{key:'laptop',name:'Laptop',price:65000,status:'available',active:true}]})).catch(err=>{throw err;});
  const value=await publicProductCache.pending; publicProductCache.value=value; publicProductCache.expiresAt=Date.now()+3000; publicProductCache.pending=null; res.json(value);
}catch(e){publicProductCache.pending=null;res.status(500).json({success:false});}});

module.exports = router;
