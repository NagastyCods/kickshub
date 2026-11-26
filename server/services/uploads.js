const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const ApiError = require('../utils/ApiError');
const { uploadDir, isCloudinaryConfigured, getCloudinary, ensureUploadDir } = require('../config/cloudinary');

const TYPES = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
};

function matchesImage(buffer, mime) {
  if (!buffer || buffer.length < 12) return false;
  if (mime === 'image/jpeg') return buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  if (mime === 'image/png') {
    return buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47;
  }
  if (mime === 'image/webp') {
    return buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP';
  }
  return false;
}

function uploadToCloudinary(buffer) {
  const cloudinary = getCloudinary();
  return new Promise((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream(
      { folder: 'kickshub', resource_type: 'image' },
      (err, result) => {
        if (err) reject(err);
        else resolve(result);
      }
    );
    stream.end(buffer);
  });
}

async function storeImage(file) {
  if (!file || !file.buffer) throw new ApiError(400, 'Choose an image');
  const ext = TYPES[file.mimetype];
  if (!ext || !matchesImage(file.buffer, file.mimetype)) {
    throw new ApiError(400, 'Upload a JPG, PNG, or WebP');
  }

  if (isCloudinaryConfigured()) {
    try {
      const result = await uploadToCloudinary(file.buffer);
      return { url: result.secure_url, publicId: result.public_id || '' };
    } catch (err) {
      const detail = err && err.message ? String(err.message).replace(/\s+/g, ' ').slice(0, 160) : '';
      throw new ApiError(502, detail ? `Image host rejected the upload: ${detail}` : 'Image host rejected the upload');
    }
  }

  ensureUploadDir();
  const name = `${Date.now()}-${crypto.randomBytes(8).toString('hex')}${ext}`;
  fs.writeFileSync(path.join(uploadDir, name), file.buffer);
  return { url: `/uploads/${name}`, publicId: '' };
}

module.exports = { storeImage };
