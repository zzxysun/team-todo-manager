/*
 * WorkBuddy 云服务公开配置（来自 workbuddy_cloud_service 返回的 publicConfig）
 * 这三个字段本身就是下发到浏览器的公开值：
 *   - publishableKey 不携带权限，服务端按发布域名做精确 Origin 校验
 *   - endpoint 是当前应用预留的发布域名，重新发布复用同一 applicationId 时不会变
 * 不要在前端写入任何长期密钥、管理员凭据，也不要手写 /.cloud/** 请求。
 */
window.WORKBUDDY_CLOUD_CONFIG = {
  endpoint: 'https://team-todo-manager.app.workbuddy.host',
  oauthRelayBaseUrl: 'https://www.workbuddy.cn/v2/as/genie-baas/oauth',
  publishableKey: 'wbpk_pWDF84AmPj2hBB9PXx3oI0_nRAh1e2cAqDTC10zKscSi4XE3o35InaE',
};
