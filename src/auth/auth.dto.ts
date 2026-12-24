import { Transform } from 'class-transformer';
import { IsEmail, IsIn, IsOptional, IsString, Matches, MaxLength, MinLength } from 'class-validator';
import { Text } from '../common/dto';

const Email = () => (target: object, key: string) => {
  Transform(({ value }) => (typeof value === 'string' ? value.trim().toLowerCase() : value))(target, key);
  IsEmail({}, { message: 'Enter a valid email address' })(target, key);
  MaxLength(254)(target, key);
};

// bcrypt reads at most 72 bytes
const NewPassword = () => (target: object, key: string) => {
  IsString()(target, key);
  MinLength(8, { message: 'Password must be at least 8 characters' })(target, key);
  MaxLength(72, { message: 'Password must be at most 72 characters' })(target, key);
};

const Code = () => Matches(/^\d{6}$/, { message: 'Enter the 6-digit code' });

export class LoginDto {
  @Email() email!: string;
  @IsString() @MaxLength(200) password!: string;
}

export class RegisterDto {
  @Email() email!: string;
  @NewPassword() password!: string;
  @Text(80, 2) name!: string;
  @IsIn(['buyer', 'worker']) role!: 'buyer' | 'worker';
  @IsOptional() @IsString() @MaxLength(20) referralCode?: string;
}

export class RefreshDto {
  @IsString() @MaxLength(200) refreshToken!: string;
}

export class TwoFactorLoginDto {
  @IsString() @MaxLength(1000) challenge!: string;
  @Code() code!: string;
}

export class CodeDto {
  @Code() code!: string;
}

export class ForgotPasswordDto {
  @Email() email!: string;
}

export class ResetPasswordDto {
  @Email() email!: string;
  @Code() code!: string;
  @NewPassword() newPassword!: string;
}

export class ChangePasswordDto {
  @IsString() @MaxLength(200) currentPassword!: string;
  @NewPassword() newPassword!: string;
}
