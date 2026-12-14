import { z } from 'zod';

export const LoginSchema = z.object({
  username: z.string().min(1, 'Username or Email is required'),
  password: z.string().min(1, 'Password is required')
});

export const RegisterSchema = z.object({
  firstname: z.string().min(1, 'First Name is required'),
  lastname: z.string().min(1, 'Last Name is required'),
  username: z
    .string()
    .min(3, 'Username must be at least 3 characters')
    .regex(/^[A-Za-z0-9_]+$/, 'Username may only contain letters, numbers, and underscores'),
  email: z.string().email('Valid Email Address is required'),
  phone: z.string().optional(),
  phonenumber: z.string().optional(),
  gender: z.string().optional().default('male'),
  password: z.string().min(8, 'Password must be at least 8 characters'),
  confirm_password: z.string().optional(),
  confirmPassword: z.string().optional(),
}).refine((data) => {
  const phoneVal = data.phone || data.phonenumber;
  return Boolean(phoneVal && phoneVal.trim().length >= 7);
}, {
  message: 'Valid phone number is required (at least 7 digits)',
  path: ['phone']
}).refine((data) => {
  const confirm = data.confirm_password || data.confirmPassword;
  if (!confirm) return true;
  return data.password === confirm;
}, {
  message: 'Passwords do not match',
  path: ['confirm_password']
});

export const VerifyCodeSchema = z.object({
  email: z.string().email().optional(),
  code: z.string().length(6, 'Verification code must be 6 digits')
});

export const ForgotPasswordSchema = z.object({
  email: z.string().email('Valid Email Address is required')
});

export const ResetPasswordSchema = z.object({
  token: z.string().min(1, 'Reset token is required'),
  password: z.string().min(8, 'Password must be at least 8 characters'),
  confirmPassword: z.string().min(8, 'Password confirmation is required')
}).refine((data) => data.password === data.confirmPassword, {
  message: 'Passwords do not match',
  path: ['confirmPassword']
});

export const ChangePasswordSchema = z.object({
  currentPassword: z.string().min(1, 'Current password is required'),
  newPassword: z.string().min(8, 'New password must be at least 8 characters'),
  confirmPassword: z.string().min(8, 'Confirm password is required')
}).refine((data) => data.newPassword === data.confirmPassword, {
  message: 'Passwords do not match',
  path: ['confirmPassword']
});

export const TransactionPinSchema = z.object({
  pin: z.string().length(4, 'PIN must be exactly 4 digits').regex(/^\d{4}$/, 'PIN must be numeric'),
  otpCode: z.string().optional()
});

export const KycSubmitSchema = z.object({
  firstname: z.string().min(1, 'First name is required'),
  lastname: z.string().min(1, 'Last name is required'),
  dob: z.string().min(1, 'Date of birth is required'),
  phone: z.string().min(1, 'Phone number is required'),
  document_type: z.string().min(1, 'Document type is required'),
  nin: z.string().min(1, 'NIN / National Identification Number is required'),
  address: z.string().min(1, 'Residential address is required'),
  city: z.string().min(1, 'City is required'),
  state: z.string().min(1, 'State is required'),
  country: z.string().default('Nigeria'),
  doc_file_url: z.string().min(1, 'Document file is required'),
  selfie_image_base64: z.string().optional().default('')
});

export const DepositInitializeSchema = z.object({
  amount: z.number().min(100, 'Minimum funding amount is ₦100').max(5_000_000, 'Maximum funding amount is ₦5,000,000 per payment')
});

export const ContactSchema = z.object({
  name: z.string().min(1, 'Full name is required'),
  email: z.string().email('Valid email is required'),
  phone: z.string().optional().default(''),
  subject: z.string().min(1, 'Subject is required'),
  message: z.string().min(1, 'Message is required')
});

export const AdminDriverCreateSchema = z.object({
  username: z.string().min(3),
  firstname: z.string().min(1),
  lastname: z.string().min(1),
  email: z.string().email(),
  phone: z.string().min(7),
  gender: z.string().default('male'),
  password: z.string().min(8),
  vehicle_assigned: z.string().min(1),
  vehicle_reg_number: z.string().min(1),
  vehicle_total_amount: z.number().positive(),
  daily_remittance: z.number().positive(),
  day_off: z.string().default('Sunday'),
  start_date: z.string(),
  end_date: z.string(),
  guarantor1_name: z.string().min(1),
  guarantor1_phone: z.string().min(1),
  guarantor1_address: z.string().min(1),
  guarantor1_occupation: z.string().optional().default(''),
  guarantor2_name: z.string().min(1),
  guarantor2_phone: z.string().min(1),
  guarantor2_address: z.string().min(1),
  guarantor2_occupation: z.string().optional().default('')
});

