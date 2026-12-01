const express = require("express");
const router = express.Router();
const auth = require("../middleware/bookAuth");
const User = require("../models/User");
const { availabilityMiddleware, getProductConfig } = require("../utils/productAvailability");
const TABLET_PRICE = 4999;
router.get("/status", auth, async (req,res)=>{
  const productConfig=await getProductConfig("tablet",TABLET_PRICE), currentPrice=productConfig.price;
  const user=await User.findById(req.user.id).select("tabletPurchase wallet").lean();
  res.set("Cache-Control","no-store");
  const tabletPurchase={...(user?.tabletPurchase||{status:"none",price:currentPrice})};
  delete tabletPurchase.studentPhoto; // Student sees status/date only; uploaded documents are admin-only.
  delete tabletPurchase.studentMarksheet;
  // Older approved orders are automatically shown at the first delivery stage.
  if(tabletPurchase.status === "approved" && !Number(tabletPurchase.deliveryStep)) {
    tabletPurchase.deliveryStep = 1;
    tabletPurchase.deliveryStatus = tabletPurchase.deliveryStatus || "Order Approved";
  }
  res.json({success:true,tabletPurchase,wallet:Number(user?.wallet||0),price:currentPrice,product:{name:productConfig.name,image:productConfig.image}});
});
router.post("/request", auth, availabilityMiddleware("tablet"), async (req,res)=>{
  const currentPrice=(await getProductConfig("tablet",TABLET_PRICE)).price;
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
  if(user.tabletPurchase?.status==="approved") return res.json({success:true,message:"Tablet order is already approved.",status:"approved"});
  if(user.tabletPurchase?.status==="pending") return res.status(409).json({success:false,message:"Your tablet order is already pending admin verification."});
  user.tabletPurchase={status:"pending",price:currentPrice,paymentReference,paymentMethod:"UPI",paymentScreenshot,paymentScreenshotName,studentPhoto,studentMarksheet,shippingAddress,requestedAt:new Date(),approvedAt:null,finalDeliveryDate:null,adminNote:""};
  await user.save(); res.json({success:true,message:"Tablet order submitted. Admin will verify payment and contact you for dispatch.",status:"pending"});
});
router.post("/wallet-purchase", auth, availabilityMiddleware("tablet"), async (req,res)=>{
  try{
    const currentPrice=(await getProductConfig("tablet",TABLET_PRICE)).price;
    const shippingAddress=String(req.body?.shippingAddress||"").trim().slice(0,1000);
    const studentPhoto=String(req.body?.studentPhoto||"").trim();
    const studentMarksheet=String(req.body?.studentMarksheet||"").trim();
    if(!/^data:image\/(jpeg|jpg|png|webp);base64,/i.test(studentPhoto)) return res.status(400).json({success:false,message:"Please upload your photo."});
    if(studentPhoto.length>1800000) return res.status(400).json({success:false,message:"Student photo is too large. Please choose a smaller image."});
    if(!/^data:image\/(jpeg|jpg|png|webp);base64,/i.test(studentMarksheet)) return res.status(400).json({success:false,message:"Please upload your marksheet."});
    if(studentMarksheet.length>1800000) return res.status(400).json({success:false,message:"Marksheet is too large. Please choose a smaller image."});
    if(shippingAddress.length<10) return res.status(400).json({success:false,message:"Please enter your complete delivery address."});
    const user=await User.findById(req.user.id); if(!user) return res.status(404).json({success:false,message:"Student not found"});
    if(user.tabletPurchase?.status==="approved") return res.json({success:true,message:"Tablet order is already approved.",wallet:Number(user.wallet||0)});
    if(user.tabletPurchase?.status==="pending") return res.status(409).json({success:false,message:"Your tablet order is already pending."});
    const balance=Number(user.wallet||0); if(balance<currentPrice) return res.status(400).json({success:false,message:`Insufficient wallet balance. You need ₹${currentPrice.toLocaleString("en-IN")}, but your balance is ₹${balance.toFixed(2)}.`});
    user.wallet=Math.round((balance-currentPrice)*100)/100;
    user.walletTransactions=user.walletTransactions||[];
    user.walletTransactions.push({time:new Date(),type:"DEBIT",amount:currentPrice,reason:`Physical Android Tablet purchase — ₹${currentPrice.toLocaleString("en-IN")}`,adminId:"SYSTEM"});
    user.tabletPurchase={status:"pending",price:currentPrice,paymentMethod:"WALLET",paymentReference:"WALLET-"+Date.now(),paymentScreenshot:"",paymentScreenshotName:"",studentPhoto,studentMarksheet,shippingAddress,requestedAt:new Date(),approvedAt:null,finalDeliveryDate:null,adminNote:"Wallet payment received. Verify order and arrange dispatch."};
    await user.save(); res.json({success:true,message:`₹${currentPrice.toLocaleString("en-IN")} deducted from wallet. Your tablet order is awaiting admin confirmation and dispatch.`,wallet:user.wallet,status:"pending"});
  }catch(err){console.error("Tablet wallet purchase error:",err);res.status(500).json({success:false,message:"Unable to place tablet order."});}
});
module.exports=router;
