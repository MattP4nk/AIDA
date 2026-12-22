import { Request, Response, NextFunction } from "express";
import { body, ValidationChain, validationResult } from "express-validator";

/**
 * Validation Middleware
 * Comprehensive input validation and sanitization for all endpoints
 */

// ==================== VALIDATION HELPERS ====================

/**
 * Handle validation errors
 */
export const handleValidationErrors = (
  req: Request,
  res: Response,
  next: NextFunction
): void => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    res.status(400).json({
      success: false,
      error: "Validation failed",
      details: errors.array().map((err) => ({
        field: err.type === "field" ? err.path : undefined,
        message: err.msg,
      })),
      timestamp: new Date().toISOString(),
    });
    return;
  }
  next();
};

// ==================== COMMON VALIDATORS ====================

/**
 * Username validation rules
 */
export const validateUsername = (): ValidationChain =>
  body("username")
    .trim()
    .isLength({ min: 3, max: 20 })
    .withMessage("Username must be 3-20 characters")
    .matches(/^[a-zA-Z0-9_-]+$/)
    .withMessage("Username can only contain letters, numbers, underscores, and hyphens");

/**
 * Email validation rules
 */
export const validateEmail = (): ValidationChain =>
  body("email")
    .trim()
    .isEmail()
    .withMessage("Invalid email address")
    .normalizeEmail()
    .isLength({ max: 255 })
    .withMessage("Email too long");

/**
 * Password validation rules
 */
export const validatePassword = (): ValidationChain =>
  body("password")
    .isLength({ min: 8, max: 128 })
    .withMessage("Password must be 8-128 characters")
    .matches(/^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)/)
    .withMessage("Password must contain uppercase, lowercase, and number");

/**
 * Message content validation
 */
export const validateMessageContent = (): ValidationChain =>
  body("content")
    .trim()
    .notEmpty()
    .withMessage("Message content cannot be empty")
    .isLength({ max: 5000 })
    .withMessage("Message too long (max 5000 characters)")
    .escape(); // Sanitize to prevent XSS

// ==================== SPECIFIC ROUTE VALIDATORS ====================

/**
 * Registration validation
 */
export const validateRegistration = (): ValidationChain[] => [
  validateUsername(),
  validateEmail(),
  validatePassword(),
];

/**
 * Login validation
 */
export const validateLogin = (): ValidationChain[] => [
  body("username")
    .trim()
    .notEmpty()
    .withMessage("Username is required"),
  body("password")
    .notEmpty()
    .withMessage("Password is required"),
];

// ==================== SANITIZATION MIDDLEWARE ====================

/**
 * General input sanitization middleware
 * Applies to all requests to prevent common injection attacks
 */
export const sanitizeInputs = (
  req: Request,
  _res: Response,
  next: NextFunction
): void => {
  // Sanitize query parameters
  if (req.query) {
    Object.keys(req.query).forEach((key) => {
      if (typeof req.query[key] === "string") {
        // Remove null bytes
        req.query[key] = (req.query[key] as string).replace(/\0/g, "");
        // Trim whitespace
        req.query[key] = (req.query[key] as string).trim();
      }
    });
  }

  // Sanitize body parameters (already handled by express-validator in routes)
  // Additional sanitization for nested objects
  if (req.body && typeof req.body === "object") {
    sanitizeObject(req.body);
  }

  next();
};

/**
 * Recursively sanitize object properties
 */
function sanitizeObject(obj: any, depth: number = 0): void {
  // Prevent deep recursion (max 5 levels)
  if (depth > 5) return;

  Object.keys(obj).forEach((key) => {
    if (typeof obj[key] === "string") {
      // Remove null bytes
      obj[key] = obj[key].replace(/\0/g, "");
      // Trim whitespace
      obj[key] = obj[key].trim();
    } else if (typeof obj[key] === "object" && obj[key] !== null) {
      sanitizeObject(obj[key], depth + 1);
    }
  });
}

// ==================== SQL INJECTION PREVENTION ====================

/**
 * Detect potential SQL injection patterns
 * Note: Prisma ORM provides built-in protection, but this adds an extra layer
 */
export const detectSqlInjection = (
  req: Request,
  res: Response,
  next: NextFunction
): void => {
  // Note: Prisma ORM provides parameterized queries as primary SQL injection defense.
  // These patterns are defense-in-depth only. Removed overly broad OR/AND patterns
  // that false-positive on normal English sentences.
  const suspiciousPatterns = [
    /(\b(SELECT|INSERT|UPDATE|DELETE|DROP|CREATE|ALTER|EXEC|EXECUTE|UNION|DECLARE)\b)/i,
    /(--|#|\/\*|\*\/)/,
    /(;.*--)/,
  ];

  const checkValue = (value: any): boolean => {
    if (typeof value === "string") {
      return suspiciousPatterns.some((pattern) => pattern.test(value));
    }
    if (typeof value === "object" && value !== null) {
      return Object.values(value).some((v) => checkValue(v));
    }
    return false;
  };

  // Check body, query, and params
  const suspicious =
    checkValue(req.body) || checkValue(req.query) || checkValue(req.params);

  if (suspicious) {
    res.status(400).json({
      success: false,
      error: "Invalid input detected",
      timestamp: new Date().toISOString(),
    });
    return;
  }

  next();
};

// ==================== XSS PREVENTION ====================

/**
 * Detect potential XSS patterns
 */
export const detectXss = (
  req: Request,
  res: Response,
  next: NextFunction
): void => {
  const xssPatterns = [
    /<script[\s>]/gi,                      // script tags (opening is enough)
    /<iframe[\s>]/gi,                      // iframe tags
    /<object[\s>]/gi,                      // object tags
    /<embed[\s>]/gi,                       // embed tags
    /<base[\s>]/gi,                        // base tags (can redirect all relative URLs)
    /javascript\s*:/gi,                    // javascript: protocol (with optional whitespace)
    /vbscript\s*:/gi,                      // vbscript: protocol
    /data\s*:\s*text\/html/gi,             // data: URI with HTML content
    /on[a-z]{3,}\s*=/gi,                   // event handlers (onclick=, onload=, onerror=, etc.) — min 3 chars after "on"
    /expression\s*\(/gi,                   // CSS expression() attacks
  ];

  const checkValue = (value: any): boolean => {
    if (typeof value === "string") {
      return xssPatterns.some((pattern) => pattern.test(value));
    }
    if (typeof value === "object" && value !== null) {
      return Object.values(value).some((v) => checkValue(v));
    }
    return false;
  };

  const hasXss =
    checkValue(req.body) || checkValue(req.query) || checkValue(req.params);

  if (hasXss) {
    res.status(400).json({
      success: false,
      error: "Invalid input detected",
      timestamp: new Date().toISOString(),
    });
    return;
  }

  next();
};

// ==================== PATH TRAVERSAL PREVENTION ====================

/**
 * Detect path traversal attempts
 */
export const detectPathTraversal = (
  req: Request,
  res: Response,
  next: NextFunction
): void => {
  const pathTraversalPatterns = [
    /\.\./,
    /\.\.\//,
    /\.\.\\/,
    /%2e%2e/i,
    /%252e/i,
  ];

  const checkValue = (value: any): boolean => {
    if (typeof value === "string") {
      return pathTraversalPatterns.some((pattern) => pattern.test(value));
    }
    if (typeof value === "object" && value !== null) {
      return Object.values(value).some((v) => checkValue(v));
    }
    return false;
  };

  const hasTraversal =
    checkValue(req.body) || checkValue(req.query) || checkValue(req.params);

  if (hasTraversal) {
    res.status(400).json({
      success: false,
      error: "Invalid path detected",
      timestamp: new Date().toISOString(),
    });
    return;
  }

  next();
};

// ==================== COMBINED SECURITY MIDDLEWARE ====================

/**
 * Apply all security checks
 * Use this middleware on routes that need comprehensive protection
 */
export const securityMiddleware = [
  sanitizeInputs,
  detectSqlInjection,
  detectXss,
  detectPathTraversal,
];
