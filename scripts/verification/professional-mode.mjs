// 冷启动和已有偏好的夹具共用真实模式按钮，不预写工作台偏好。
export async function useProfessionalMode(page) {
  const mode = page.locator('body[data-workspace-mode] #workspace-mode');
  await mode.waitFor();
  if (await page.locator('body[data-workspace-mode="simple"]').count()) await mode.click();
  await page.locator('body[data-workspace-mode="pro"] .workspace-view-switch').waitFor();
}
