import type { Rule } from 'antd/es/form';

export const newPasswordHint = '至少 8 位，包含英文字母和数字，符号可选';

/** 在首次初始化和后台建号时使用相同的新密码校验规则。 */
export const newPasswordRules: Rule[] = [
  { required: true, message: '请输入密码' },
  {
    /** 校验新密码的长度及字母、数字要求。 */
    async validator(_, value?: string) {
      if (!value) return;
      if (value.length < 8 || value.length > 128 || !/[A-Za-z]/.test(value) || !/[0-9]/.test(value)) {
        throw new Error('密码须为 8–128 个字符，包含英文字母和数字');
      }
    },
  },
];
