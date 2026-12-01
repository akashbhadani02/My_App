const express = require("express");
const router = express.Router();
const auth = require("../middleware/bookAuth");
const User = require("../models/User");
const { availabilityMiddleware, getProductConfig } = require("../utils/productAvailability");
const LAPTOP_PRICE = 65000;
router.get("/status", auth, async (req,res)=>{
  const productConfig=await getProductConfig("laptop",LAPTOP_PRICE), currentPrice=productConfig.price;
  const user=await User.findById(req.user.id).select("laptopPurchase wallet").lean();
  res.set("Cache-Control","no-store");
  const laptopPurchase={...(user?.laptopPurchase||{status:"none",price:currentPrice})};
  delete laptopPurchase.studentPhoto; // Student sees status/date only; uploaded documents are admin-only.
  delete laptopPurchase.studentMarksheet;
  // Older approved orders are automatically shown at the first delivery stage.
  if(laptopPurchase.status === "approved" && !Number(laptopPurchase.deliveryStep)) {
    laptopPurchase.deliveryStep = 1;
    laptopPurchase.deliveryStatus = laptopPurchase.deliveryStatus || "Order Approved";
  }
  res.json({success:true,laptopPurchase,wallet:Number(user?.wallet||0),price:currentPrice,product:{name:productConfig.name,image:productConfig.image}});
});
router.post("/request", auth, availabilityMiddleware("laptop"), async (req,res)=>{
  const currentPrice=(await getProductConfig("laptop",LAPTOP_PRICE)).price;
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
  user.laptopPurchase={status:"pending",price:currentPrice,paymentReference,paymentMethod:"UPI",paymentScreenshot,paymentScreenshotName,studentPhoto,studentMarksheet,shippingAddress,requestedAt:new Date(),approvedAt:null,finalDeliveryDate:null,adminNote:""};
  await user.save(); res.json({success:true,message:"Laptop order submitted. Admin will verify payment and contact you for dispatch.",status:"pending"});
});
router.post("/wallet-purchase", auth, availabilityMiddleware("laptop"), async (req,res)=>{
  try{
    const currentPrice=(await getProductConfig("laptop",LAPTOP_PRICE)).price;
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
    const balance=Number(user.wallet||0); if(balance<currentPrice) return res.status(400).json({success:false,message:`Insufficient wallet balance. You need ₹${currentPrice.toLocaleString("en-IN")}, but your balance is ₹${balance.toFixed(2)}.`});
    user.wallet=Math.round((balance-currentPrice)*100)/100;
    user.walletTransactions=user.walletTransactions||[];
    user.walletTransactions.push({time:new Date(),type:"DEBIT",amount:currentPrice,reason:`Physical Android Laptop purchase — ₹${currentPrice.toLocaleString("en-IN")}`,adminId:"SYSTEM"});
    user.laptopPurchase={status:"pending",price:currentPrice,paymentMethod:"WALLET",paymentReference:"WALLET-"+Date.now(),paymentScreenshot:"",paymentScreenshotName:"",studentPhoto,studentMarksheet,shippingAddress,requestedAt:new Date(),approvedAt:null,finalDeliveryDate:null,adminNote:"Wallet payment received. Verify order and arrange dispatch."};
    await user.save(); res.json({success:true,message:`₹${currentPrice.toLocaleString("en-IN")} deducted from wallet. Your laptop order is awaiting admin confirmation and dispatch.`,wallet:user.wallet,status:"pending"});
  }catch(err){console.error("Laptop wallet purchase error:",err);res.status(500).json({success:false,message:"Unable to place laptop order."});}
});
module.exports=router;
