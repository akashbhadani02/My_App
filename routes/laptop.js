const express = require("express");
const router = express.Router();
const auth = require("../middleware/bookAuth");
const User = require("../models/User");
const { assertProductAvailable, getProductStatus } = require("../utils/productAvailability");
const LAPTOP_PRICE = 65000;
router.get("/status", auth, async (req,res)=>{
  const user=await User.findById(req.user.id).select("laptopPurchase wallet").lean();
  res.set("Cache-Control","no-store");
  const laptopPurchase={...(user?.laptopPurchase||{status:"none",price:LAPTOP_PRICE})};
  delete laptopPurchase.studentPhoto; // Student sees status/date only; uploaded documents are admin-only.
  delete laptopPurchase.studentMarksheet;
  // Older approved orders are automatically shown at the first delivery stage.
  if(laptopPurchase.status === "approved" && !Number(laptopPurchase.deliveryStep)) {
    laptopPurchase.deliveryStep = 1;
    laptopPurchase.deliveryStatus = laptopPurchase.deliveryStatus || "Order Approved";
  }
  const productStatus = await getProductStatus("laptop");
  res.json({success:true,productStatus,laptopPurchase,wallet:Number(user?.wallet||0),price:LAPTOP_PRICE});
});
router.post("/request", auth, async (req,res)=>{
  try { await assertProductAvailable("laptop"); } catch(e) { return res.status(e.status||409).json({success:false,message:e.message}); }
  const paymentReference=String(req.body?.paymentReference||"").trim();
  const paymentScreenshot=String(req.body?.paymentScreenshot||"").trim();
  const paymentScreenshotName=String(req.body?.paymentScreenshotName||"").trim().slice(0,120);
  const studentPhoto=String(req.body?.studentPhoto||"").trim();
  const studentMarksheet=String(req.body?.studentMarksheet||"").trim();
  const shippingAddress=String(req.body?.shippingAddress||"").trim().slice(0,1000);
  if(shippingAddress.length<10) return res.status(400).json({success:false,message:"Please enter your complete delivery address."});
  if(!/^data:image\/(jpeg|jpg|png|webp);base64,/i.test(studentPhoto)) return res.status(400).json({success:false,message:"Please upload your photo."});
  if(studentPhoto.length>1800000) return res.status(400).json({success:false,message:"Student photo is too large. Please choose a smaller image."});
  if(!/^data:image\/(jpeg|jpg|png|webp);base64,/i.test(studentMarksheet)) return res.status(400).json({success:false,message:"Please upload your marksheet."});
  if(studentMarksheet.length>1800000) return res.status(400).json({success:false,message:"Marksheet is too large. Please choose a smaller image."});
  if(paymentReference.length<3) return res.status(400).json({success:false,message:"Please enter a valid UTR / payment reference."});
  if(!/^data:image\/(jpeg|jpg|png|webp);base64,/i.test(paymentScreenshot)) return res.status(400).json({success:false,message:"Please upload the payment screenshot."});
  if(paymentScreenshot.length>2200000) return res.status(400).json({success:false,message:"Screenshot is too large. Please choose a smaller image."});
  const user=await User.findById(req.user.id); if(!user) return res.status(404).json({success:false,message:"Student not found"});
  if(user.laptopPurchase?.status==="approved") return res.json({success:true,message:"Laptop order is already approved.",status:"approved"});
  if(user.laptopPurchase?.status==="pending") return res.status(409).json({success:false,message:"Your laptop order is already pending admin verification."});
  user.laptopPurchase={status:"pending",price:LAPTOP_PRICE,paymentReference,paymentMethod:"UPI",paymentScreenshot,paymentScreenshotName,studentPhoto,studentMarksheet,shippingAddress,requestedAt:new Date(),approvedAt:null,finalDeliveryDate:null,adminNote:""};
  await user.save(); res.json({success:true,message:"Laptop order submitted. Admin will verify payment and contact you for dispatch.",status:"pending"});
});
router.post("/wallet-purchase", auth, async (req,res)=>{
  try{ await assertProductAvailable("laptop");
    const shippingAddress=String(req.body?.shippingAddress||"").trim().slice(0,1000);
    const studentPhoto=String(req.body?.studentPhoto||"").trim();
    const studentMarksheet=String(req.body?.studentMarksheet||"").trim();
    if(!/^data:image\/(jpeg|jpg|png|webp);base64,/i.test(studentPhoto)) return res.status(400).json({success:false,message:"Please upload your photo."});
    if(studentPhoto.length>1800000) return res.status(400).json({success:false,message:"Student photo is too large. Please choose a smaller image."});
    if(!/^data:image\/(jpeg|jpg|png|webp);base64,/i.test(studentMarksheet)) return res.status(400).json({success:false,message:"Please upload your marksheet."});
    if(studentMarksheet.length>1800000) return res.status(400).json({success:false,message:"Marksheet is too large. Please choose a smaller image."});
    if(shippingAddress.length<10) return res.status(400).json({success:false,message:"Please enter your complete delivery address."});
    const user=await User.findById(req.user.id); if(!user) return res.status(404).json({success:false,message:"Student not found"});
    if(user.laptopPurchase?.status==="approved") return res.json({success:true,message:"Laptop order is already approved.",wallet:Number(user.wallet||0)});
    if(user.laptopPurchase?.status==="pending") return res.status(409).json({success:false,message:"Your laptop order is already pending."});
    const balance=Number(user.wallet||0); if(balance<LAPTOP_PRICE) return res.status(400).json({success:false,message:`Insufficient wallet balance. You need ₹${LAPTOP_PRICE.toLocaleString("en-IN")}, but your balance is ₹${balance.toFixed(2)}.`});
    user.wallet=Math.round((balance-LAPTOP_PRICE)*100)/100;
    user.walletTransactions=user.walletTransactions||[];
    user.walletTransactions.push({time:new Date(),type:"DEBIT",amount:LAPTOP_PRICE,reason:"Physical Android Laptop purchase — ₹65,000",adminId:"SYSTEM"});
    user.laptopPurchase={status:"pending",price:LAPTOP_PRICE,paymentMethod:"WALLET",paymentReference:"WALLET-"+Date.now(),paymentScreenshot:"",paymentScreenshotName:"",studentPhoto,studentMarksheet,shippingAddress,requestedAt:new Date(),approvedAt:null,finalDeliveryDate:null,adminNote:"Wallet payment received. Verify order and arrange dispatch."};
    await user.save(); res.json({success:true,message:"₹65,000 deducted from wallet. Your laptop order is awaiting admin confirmation and dispatch.",wallet:user.wallet,status:"pending"});
  }catch(err){console.error("Laptop wallet purchase error:",err);res.status(500).json({success:false,message:"Unable to place laptop order."});}
});
module.exports=router;
