const ProductPrice = require('../models/ProductPrice');
async function getProductStatus(key) {
  try {
    const doc = await ProductPrice.findOne().lean();
    const product = doc?.products?.find(p => String(p.key).toLowerCase() === key);
    if (product && product.active === false) return 'out-of-stock';
    return product?.status || 'available';
  } catch (_) { return 'available'; }
}
async function assertProductAvailable(key) {
  const status = await getProductStatus(key);
  if (status !== 'available') {
    const label = status === 'coming-soon' ? 'Coming Soon' : 'Out of Stock';
    const error = new Error(`${label}: this product is not available for purchase right now.`);
    error.status = 409;
    throw error;
  }
}
module.exports = { getProductStatus, assertProductAvailable };
