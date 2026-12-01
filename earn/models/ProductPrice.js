const mongoose=require("mongoose");
const schema=new mongoose.Schema({products:{type:[{name:{type:String,trim:true,required:true},key:{type:String,trim:true,required:true},price:{type:Number,min:0,required:true},image:{type:String,default:""},imageData:{type:String,default:""},description:{type:String,default:""},features:{type:String,default:""},status:{type:String,enum:["available","coming-soon","out-of-stock"],default:"available"},active:{type:Boolean,default:true}}],default:[]}}, {timestamps:true});
module.exports=mongoose.models.ProductPrice||mongoose.model("ProductPrice",schema);
