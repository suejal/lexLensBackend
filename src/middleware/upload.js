const path = require('path');
const fs = require('fs');
const multer = require('multer');

// Ensure uploads directory exists
const uploadDir = process.env.UPLOAD_DIR || 'uploads';
if (!fs.existsSync(uploadDir)) {
  fs.mkdirSync(uploadDir, { recursive: true });
}

// Magic byte signatures for file type validation
const FILE_SIGNATURES = {
  pdf: Buffer.from([0x25, 0x50, 0x44, 0x46]),       // %PDF
  docx: Buffer.from([0x50, 0x4B, 0x03, 0x04]),       // PK.. (ZIP-based)
  doc: Buffer.from([0xD0, 0xCF, 0x11, 0xE0]),        // OLE compound
};

/**
 * Validate file magic bytes after upload
 * Returns true if file signature matches expected type, or if it's a text file
 */
function validateMagicBytes(filePath, ext) {
  try {
    if (ext === '.txt') {
      // TXT files have no magic bytes — just verify it's valid UTF-8 text
      const sample = Buffer.alloc(512);
      const fd = fs.openSync(filePath, 'r');
      fs.readSync(fd, sample, 0, 512, 0);
      fs.closeSync(fd);
      // Check for null bytes (binary file masquerading as text)
      return !sample.includes(0x00);
    }

    const header = Buffer.alloc(4);
    const fd = fs.openSync(filePath, 'r');
    fs.readSync(fd, header, 0, 4, 0);
    fs.closeSync(fd);

    if (ext === '.pdf') {
      return header.compare(FILE_SIGNATURES.pdf, 0, 4, 0, 4) === 0;
    }
    if (ext === '.docx') {
      return header.compare(FILE_SIGNATURES.docx, 0, 4, 0, 4) === 0;
    }
    if (ext === '.doc') {
      return header.compare(FILE_SIGNATURES.doc, 0, 4, 0, 4) === 0;
    }
    return false;
  } catch {
    return false;
  }
}

// Configure storage
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    cb(null, uploadDir);
  },
  filename: (req, file, cb) => {
    const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
    const ext = path.extname(file.originalname);
    const basename = path.basename(file.originalname, ext);
    const sanitizedBasename = basename.replace(/[^a-zA-Z0-9-_]/g, '_');
    cb(null, `${uniqueSuffix}-${sanitizedBasename}${ext}`);
  }
});

// File filter - only allow PDF, DOCX, TXT
const fileFilter = (req, file, cb) => {
  const allowedMimes = [
    'application/pdf',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/msword',
    'text/plain'
  ];

  const allowedExts = ['.pdf', '.docx', '.doc', '.txt'];
  const ext = path.extname(file.originalname).toLowerCase();

  if (allowedMimes.includes(file.mimetype) || allowedExts.includes(ext)) {
    cb(null, true);
  } else {
    cb(new Error('Invalid file type. Only PDF, DOCX, and TXT files are allowed.'), false);
  }
};

// Configure multer
const upload = multer({
  storage: storage,
  fileFilter: fileFilter,
  limits: {
    fileSize: parseInt(process.env.MAX_FILE_SIZE) || 10 * 1024 * 1024, // 10MB default
  }
});

// Error handling middleware for multer — also validates magic bytes post-upload
const handleUploadError = (err, req, res, next) => {
  if (err instanceof multer.MulterError) {
    if (err.code === 'LIMIT_FILE_SIZE') {
      return res.status(400).json({
        error: { message: 'File size must be less than 10MB', code: 'FILE_TOO_LARGE' }
      });
    }
    return res.status(400).json({
      error: { message: err.message, code: 'UPLOAD_ERROR' }
    });
  } else if (err) {
    return res.status(400).json({
      error: { message: err.message, code: 'INVALID_FILE' }
    });
  }

  // Post-upload magic byte validation
  if (req.file) {
    const ext = path.extname(req.file.originalname).toLowerCase();
    if (!validateMagicBytes(req.file.path, ext)) {
      // Delete the suspicious file
      try { fs.unlinkSync(req.file.path); } catch { /* ignore */ }
      return res.status(400).json({
        error: { message: 'File content does not match its extension. Upload rejected.', code: 'INVALID_FILE_SIGNATURE' }
      });
    }
  }

  next();
};

module.exports = {
  upload,
  handleUploadError,
  validateMagicBytes
};