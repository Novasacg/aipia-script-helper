/** 从 Authorization 头中取出 Bearer 凭据；缺省或空值统一返回空字符串。 */
export function bearerToken(header: string | undefined): string {
  return (header ?? "").replace(/^Bearer\s+/i, "").trim();
}
