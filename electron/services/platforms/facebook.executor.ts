import { Page } from 'playwright'
import { AutomationService } from '../automation.service'
import { SelfHealingService } from '../self-healing.service'
import { IPlatformExecutor } from './platform-executor.interface'

import { StoreService } from '../store.service'
import { createUniqueHashMediaCopy, resolveSpintax } from '../browser-profile.service'
import {
  humanClick,
  humanInsertPostText,
  humanMoveTo,
  humanType,
  randomInt,
  sleep,
} from '../messenger/human-browser.utils'

const GROUP_POST_COOLDOWN_HOURS = Number(process.env.GROUP_POST_COOLDOWN_HOURS) || 2
const GROUP_POST_COOLDOWN_MS = GROUP_POST_COOLDOWN_HOURS * 60 * 60_000

export class FacebookExecutor implements IPlatformExecutor {
  readonly platform = 'FACEBOOK'

  // Trạng thái cày theo lô (Batching) của các Page thuộc từng Account
  private accountPageState: Record<string, { mainAccountName: string | null, pageIndex: number, tasksDone: number, maxTasks: number, pageCount?: number }> = {};

  private scannerService?: any;
  private groupJoinAnswerer?: (question: string) => Promise<string | null>

  constructor(
    private readonly automationService: AutomationService,
    private readonly selfHealingService: SelfHealingService,
    private readonly store?: StoreService,
    scannerService?: any
  ) {
    this.scannerService = scannerService;
  }

  setScannerService(scanner: any) {
    this.scannerService = scanner;
  }

  setGroupJoinAnswerer(answerer: (question: string) => Promise<string | null>): void {
    this.groupJoinAnswerer = answerer
  }

  async performAction(page: Page, task: any, account?: any, shouldStop?: () => boolean): Promise<boolean | string> {
    try {
      if (shouldStop?.()) return false;
      const accountId = account?.id || 'default';
      // 1. Tráo đổi thân phận: Chuyển sang tư cách Page để làm bia đỡ đạn
      await this.switchToPageContext(page, accountId);

      // 2. Chuyển Page xong Facebook thường văng về Home, nên phải vào lại Target URL
      if (task.campaign.actionType !== 'SHARE_GROUP' && task.campaign.actionType !== 'POST_GROUP') {
        console.log(`[Facebook] Điều hướng lại tới URL mục tiêu: ${task.campaign.targetUrl}`);
        await page.goto(task.campaign.targetUrl, { waitUntil: 'domcontentloaded' });
        await this.automationService.wait(4000);
      }

      if (shouldStop?.()) return false;

      const actionType = task.campaign.metadata?.realActionType || task.campaign.actionType;
      switch (actionType) {
        case 'LIKE':
          return await this.clickLikeButton(page)

        case 'LOVE':
        case 'HAHA':
        case 'WOW':
        case 'SAD':
        case 'ANGRY':
          return await this.clickReactionButton(page, actionType)

        case 'FOLLOW':
          return await this.clickFollowButton(page)

        case 'SHARE_GROUP':
          return await this.shareToGroup(page, task, accountId, shouldStop)

        case 'POST_GROUP':
          return await this.postToGroup(page, task, accountId, shouldStop)

        case 'JOIN_GROUPS':
          return await this.joinGroupsFromList(page, task, accountId, shouldStop)

        case 'COMMENT':
          console.warn('[Facebook] COMMENT chưa được implement')
          return false

        default:
          console.warn(`[Facebook] Không hỗ trợ actionType: ${actionType}`)
          return false
      }
    } catch (err) {
      console.error('[Facebook] performAction error:', err)
      return false
    }
  }

  private async switchToPageContext(page: Page, accountId: string = 'default'): Promise<boolean> {
    try {
      console.log(`[Facebook] Đang kiểm tra và tráo đổi sang tư cách Page (Account: ${accountId})...`);
      
      // Bấm vào Menu Account (Góc trên phải)
      const accountBtnSelectors = [
        'svg[aria-label="Tài khoản"]',
        'svg[aria-label="Account"]',
        'svg[aria-label^="Trang cá nhân"]',
        'div[aria-label="Tài khoản"][role="button"]',
        'div[aria-label="Account"][role="button"]',
        'image' // Nút avatar góc trên cùng thường là SVG chứa thẻ image
      ];
      
      let accountBtnClicked = false;
      for (const sel of accountBtnSelectors) {
         if (await this.automationService.simulateHumanClick(page, sel)) {
            accountBtnClicked = true;
            break;
         }
      }

      if (!accountBtnClicked) {
         console.log('[Facebook] Không tìm thấy nút Avatar Menu (Account). Có thể do chưa đăng nhập hoặc đổi UI!');
         return false;
      }
      
      await this.automationService.wait(2000);

      // Tìm nút "Xem tất cả trang cá nhân"
      const seeAllBtn = page.locator('div[role="button"]').filter({ hasText: /Xem tất cả trang cá nhân|See all profiles/i });
      if (await seeAllBtn.isVisible()) {
          await seeAllBtn.click();
          await this.automationService.wait(1500);
      }
      
      // Đợi Menu mở ra
      await this.automationService.wait(2000);
      
      // CHIẾN THUẬT SIÊU CHUẨN: Chỉ quét bên trong cái Modal (Menu) vừa bật ra
      // Các Modal của Facebook luôn có role="dialog" hoặc role="menu"
      const textSpans = await page.locator('div[role="dialog"] span[dir="auto"], div[role="menu"] span[dir="auto"]').all();
      
      const validProfiles: any[] = [];
      if (textSpans.length > 0) {
          for (const span of textSpans) {
              if (await span.isVisible()) {
                  const text = await span.textContent();
                  if (text && text.trim().length > 0 && text.trim().length < 60) {
                      const t = text.toLowerCase();
                      // Lọc menu items
                      const isMenuItem = t.includes('thông báo') || t.includes('cài đặt') || t.includes('đăng xuất') || t.includes('trợ giúp') || t.includes('xem tất cả') || t.includes('quảng cáo') || t.includes('select profile') || t.includes('chọn trang cá nhân') || t.includes('chọn trang') || t.includes('tạo trang') || t.includes('create page');
                      // Lọc chuỗi thông báo số lượng kiểu "1 unseen updates", "2 notifications", "3 tin nhắn"
                      const isNotificationCount = /\d+\s*(unseen|notification|update|tin nh\u1eafn|th\u00f4ng b\u00e1o|ho\u1ea1t \u0111\u1ed9ng)/i.test(t);
                      if (!isMenuItem && !isNotificationCount) {
                          validProfiles.push(span);
                      }
                  }
              }
          }
      } else {
          console.log('[Facebook] Không tìm thấy Text nào trong Menu, Facebook có thể đã đổi cấu trúc HTML.');
      }
      
      // Lọc trùng lặp
      const uniqueProfiles: any[] = [];
      const seenTexts = new Set();
      for (const p of validProfiles) {
          const t = (await p.textContent())?.trim();
          if (t && !seenTexts.has(t)) {
              seenTexts.add(t);
              uniqueProfiles.push(p);
          }
      }

      if (uniqueProfiles.length > 1) {
          let state = this.accountPageState[accountId] || this.store?.getAccountPageState(accountId) || undefined;
          if (state) this.accountPageState[accountId] = state;
          
          if (!state) {
              console.log('[Facebook] Lần đầu khởi tạo Account: Đang xác minh danh tính Nick chính...');
              // Đóng menu avatar để điều hướng
              await page.keyboard.press('Escape');
              await this.automationService.wait(1000);
              
              // Thử vào link tạo Page. Chỉ Nick chính mới vào được.
              await page.goto('https://www.facebook.com/pages/creation/', { waitUntil: 'domcontentloaded' });
              await this.automationService.wait(3000);
              const isPage = await page.getByText(/Bạn hiện không xem được nội dung này|This content isn't available right now/i).isVisible();
              
              let mainName = '';
              if (isPage) {
                  console.log('[Facebook] Trình duyệt đang kẹt ở thân phận Page. Đang tráo đổi về Nick chính để lấy gốc...');
                  await page.goto('https://www.facebook.com/');
                  await this.automationService.wait(3000);
                  
                  // Mở menu và chọn index 1 (vì khi ở Page, Nick chính luôn ở index 1)
                  await this.automationService.simulateHumanClick(page, 'svg[aria-label="Trang cá nhân của bạn"], svg[aria-label="Your profile"]', { index: 'last' });
                  await this.automationService.wait(1500);
                  await this.automationService.wait(2000);
                  
                  const textSpans2 = await page.locator('div[role="dialog"] span[dir="auto"], div[role="menu"] span[dir="auto"]').all();
                  const valids: any[] = [];
                  if (textSpans2.length > 0) {
                      for (const span of textSpans2) {
                          if (await span.isVisible()) {
                              const text = await span.textContent();
                              if (text && text.trim().length > 0 && text.trim().length < 60) {
                                  const t = text.toLowerCase();
                                  const isMenuItem = t.includes('thông báo') || t.includes('cài đặt') || t.includes('đăng xuất') || t.includes('trợ giúp') || t.includes('xem tất cả') || t.includes('quảng cáo');
                                  const isNotificationCount = /\d+\s*(unseen|notification|update|tin nhắn|thông báo|hoạt động)/i.test(t);
                                  if (!isMenuItem && !isNotificationCount) {
                                      valids.push(span);
                                  }
                              }
                          }
                      }
                  }
                  
                  const uniqueValids: any[] = [];
                  const seenT = new Set();
                  for (const p of valids) {
                      const t = (await p.textContent())?.trim();
                      if (t && !seenT.has(t)) {
                          seenT.add(t);
                          uniqueValids.push(p);
                      }
                  }
                  
                  if (uniqueValids.length > 1) {
                      mainName = await uniqueValids[1].textContent() || 'Unknown';
                      // Dùng toạ độ chuột để click chắc chắn 100% thay vì hàm click ảo
                      const targetBox = await uniqueValids[1].boundingBox();
                      if (targetBox) {
                          await page.mouse.click(targetBox.x + targetBox.width / 2, targetBox.y + targetBox.height / 2);
                      } else {
                          await uniqueValids[1].click({ force: true });
                      }
                      await page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 5000 }).catch(() => {});
                      await this.automationService.wait(4000); // Giảm từ 8s xuống 4s
                  }
              } else {
                  console.log('[Facebook] Đang ở sẵn Nick chính!');
                  // Lấy tên Nick chính từ uniqueProfiles[0] (tên đầu tiên trong menu là nick đang hoạt động)
                  // Đây là cách đáng tin cậy hơn là dùng aria-checked (FB mới không dùng nữa)
                  await page.keyboard.press('Escape');
              }

              const randomTasksForPage = () => Math.floor(Math.random() * 3) + 2; // Random 2–4 bài/Page
              state = { 
                  mainAccountName: mainName, 
                  pageIndex: 0, 
                  tasksDone: 0, 
                  maxTasks: randomTasksForPage()
              };
              this.accountPageState[accountId] = state;
              this.store?.setAccountPageState(accountId, state);
              console.log(`[Facebook] ✅ Đã lưu bộ nhớ Nick chính là: "${mainName}"`);
              
              // Return để chạy lại hàm này với thân phận đã reset
              return await this.switchToPageContext(page, accountId);
          }

          // Tạo danh sách CHỈ CHỨA PAGE bằng cách loại bỏ Nick chính
          // Lấy mainAccountName từ uniqueProfiles[0] nếu chưa có (chưa biết tên chính xác)
          let mainAccountName = state.mainAccountName || '';
          if (!mainAccountName || mainAccountName === 'Unknown') {
              mainAccountName = (await uniqueProfiles[0].textContent())?.trim() || 'Unknown';
              state.mainAccountName = mainAccountName;
              console.log(`[Facebook] Tự động xác định Nick chính từ vị trí [0]: "${mainAccountName}"`);
          }

          const pagesOnly: any[] = [];
          for (let i = 0; i < uniqueProfiles.length; i++) {
              const p = uniqueProfiles[i];
              const name = (await p.textContent())?.trim() || '';
              
              // name.includes(mainAccountName): kiểm tra xuôi — tên hiển thị có chứa tên nick chính không
              // (ví dụ: "GHỆ ch hàng" có "1 notification" đính kèm, nhưng đó là Page, không phải Nick chính)
              const isMain = name.includes(mainAccountName) || mainAccountName.includes(name);
              if (!isMain) {
                  pagesOnly.push(p);
              }
          }

          if (pagesOnly.length > 0) {
              const randomTasksForPage = () => Math.floor(Math.random() * 3) + 2; // Random 2–4 bài/Page
              if (state.maxTasks < 2 || state.maxTasks > 4) {
                  state.maxTasks = randomTasksForPage();
              }
              state.pageCount = pagesOnly.length; // Lưu lại số lượng page để tính toán sau này
              if (state.tasksDone >= state.maxTasks || state.pageIndex >= pagesOnly.length) {
                  // Hết Quota hoặc Index vượt quá mảng -> Chuyển sang Page tiếp theo theo vòng lặp (Round Robin)
                  state.pageIndex++;
                  if (state.pageIndex >= pagesOnly.length) {
                      state.pageIndex = 0; // Xoay vòng lại từ Page đầu tiên
                      // Hết cả vòng Page của nick -> cho nick nghỉ 1 giờ rồi mới chạy lại từ Page #1
                      this.store?.setAccountRestUntil(accountId, Date.now() + 60 * 60 * 1000);
                      console.log(`[Facebook] ⏳ Đã xoay hết ${pagesOnly.length} Page của nick ${accountId} -> nghỉ 1 giờ rồi chạy lại từ Page #1.`);
                  }
                  state.tasksDone = 0;
                  state.maxTasks = randomTasksForPage();
              }
              this.store?.setAccountPageState(accountId, state);
              
              const targetProfile = pagesOnly[state.pageIndex];
              const profileName = await targetProfile.textContent();
              
              // Kiểm tra xem nó có đang được chọn không (dựa vào aria-checked hoặc icon checkmark)
              const isChecked = await targetProfile.getAttribute('aria-checked');
              const hasCheckmark = await targetProfile.locator('svg').count() > 1; // Thường nick đang chọn sẽ có 2 svg (1 avatar, 1 checkmark)
              
              if (isChecked === 'true' || isChecked === 'mixed' || hasCheckmark) {
                  console.log(`[Facebook] Đã ở tư cách Page (${profileName}), sẵn sàng làm nhiệm vụ (Đã cày ${state.tasksDone}/${state.maxTasks} bài).`);
                  await page.keyboard.press('Escape');
                  return true;
              }

              console.log(`[Facebook] Đang click chuyển sang Page: ${profileName}... (Bắt đầu lô ${state.maxTasks} bài)`);
              
              try {
                  // Leo lên thẻ cha có role radio/button từ chính cái span đã lấy được (XPath ancestor)
                  // Đây là cách chính xác nhất, tránh click nhầm vì FB đánh pointer-events:none trên span
                  const clickable = targetProfile.locator('xpath=ancestor::div[@role="radio" or @role="menuitemradio" or @role="button" or @role="listitem"][1]');
                  const clickableCount = await clickable.count();
                  if (clickableCount > 0) {
                      await clickable.first().click({ force: true });
                  } else {
                      // Fallback: dùng tọa độ chuột trực tiếp
                      const targetBox = await targetProfile.boundingBox();
                      if (targetBox) {
                          await page.mouse.click(targetBox.x + targetBox.width / 2, targetBox.y + targetBox.height / 2);
                      } else {
                          await targetProfile.click({ force: true });
                      }
                  }
              } catch (e) {
                  console.error(`[Facebook] Lỗi khi click đổi page: ${e}`);
                  await targetProfile.click({ force: true }).catch(() => {});
              }
              
              state.tasksDone++;
              this.store?.setAccountPageState(accountId, state);
              
              await page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 5000 }).catch(() => {});
              await this.automationService.wait(8000); // Tăng thời gian chờ lên 8 giây để chắc chắn FB đã load xong UI mới
              console.log('[Facebook] Đổi thân phận thành Page thành công!');
              return true;
          } else {
              console.log(`[Facebook] Nick này chỉ có nick chính, không có Page nào khác.`);
              await page.keyboard.press('Escape');
              return false;
          }
      } else {
          console.log(`[Facebook] Nick này chưa có Page nào (tìm thấy ${validProfiles.length} profile), sẽ đành lấy thân mình (nick chính) ra đỡ đạn.`);
          await page.keyboard.press('Escape');
          return false;
      }
    } catch (e) {
      console.log('[Facebook] Lỗi khi chuyển Page:', e);
      return false;
    }
  }

  /**
   * Đảm bảo tài khoản đang ở tư cách Cá Nhân (Personal Profile) để nhắn tin Messenger và quét nhóm riêng tư.
   * Nếu đang kẹt ở Fanpage thì tự động bấm đổi về Nick chính.
   */
  async ensurePersonalProfile(page: Page): Promise<boolean> {
    try {
      if (page.isClosed()) return false;
      console.log('[Facebook] 👤 Đang kiểm tra để đảm bảo ở tư cách Tài khoản cá nhân...');

      // Kiểm tra xem hiện tại có đang ở Page không
      const isPage = await page.evaluate(() => {
        const text = document.body.innerText || '';
        return text.includes('Chuyển sang trang') || text.includes('Quản lý Trang') || text.includes('Bảng điều khiển chuyên nghiệp') || text.includes('Professional dashboard');
      }).catch(() => false);

      if (!isPage) {
        console.log('[Facebook] ✅ Đang ở sẵn Tài khoản cá nhân.');
        return true;
      }

      console.log('[Facebook] 🔄 Đang ở Fanpage! Tiến hành tráo đổi về Tài khoản cá nhân...');
      await page.goto('https://www.facebook.com/', { waitUntil: 'domcontentloaded' });
      await this.automationService.wait(2000);

      // Bấm vào Menu Avatar
      const accountBtnSelectors = [
        'svg[aria-label="Trang cá nhân của bạn"]',
        'svg[aria-label="Your profile"]',
        'svg[aria-label="Tài khoản"]',
        'svg[aria-label="Account"]',
        'div[aria-label="Tài khoản"][role="button"]',
        'div[aria-label="Account"][role="button"]',
        'image'
      ];

      for (const sel of accountBtnSelectors) {
        if (await this.automationService.simulateHumanClick(page, sel)) {
          break;
        }
      }
      await this.automationService.wait(2000);

      // Quét các profile trong menu
      const textSpans = await page.locator('div[role="dialog"] span[dir="auto"], div[role="menu"] span[dir="auto"]').all();
      const valids: any[] = [];
      for (const span of textSpans) {
        if (await span.isVisible()) {
          const text = await span.textContent();
          if (text && text.trim().length > 0 && text.trim().length < 60) {
            const t = text.toLowerCase();
            const isMenuItem = t.includes('thông báo') || t.includes('cài đặt') || t.includes('đăng xuất') || t.includes('trợ giúp') || t.includes('xem tất cả') || t.includes('quảng cáo');
            if (!isMenuItem) valids.push(span);
          }
        }
      }

      // Khi ở Page thì Tài khoản cá nhân chính thường nằm ở vị trí thứ 2 (index 1)
      if (valids.length > 1) {
        const targetBox = await valids[1].boundingBox();
        if (targetBox) {
          await page.mouse.click(targetBox.x + targetBox.width / 2, targetBox.y + targetBox.height / 2);
        } else {
          await valids[1].click({ force: true });
        }
        await page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 6000 }).catch(() => {});
        await this.automationService.wait(3000);
        console.log('[Facebook] ✅ Đã chuyển về Tài khoản cá nhân thành công!');
        return true;
      } else {
        await page.keyboard.press('Escape');
      }
      return false;
    } catch (err) {
      console.warn('[Facebook] Lỗi khi đổi về tài khoản cá nhân:', err);
      return false;
    }
  }

  private async clickLikeButton(page: Page): Promise<boolean> {
    console.log('[Facebook] Bắt đầu tìm nút Like...');
    
    // Mở rộng bộ nhận diện nút Like cho cả tiếng Việt, Anh, và UI mới
    // BỎ CÁC SELECTOR `span` ĐỂ TRÁNH CLICK NHẦM VÀO SỐ LƯỢNG LIKE HOẶC CHỮ "THÍCH" TRONG ẢNH
    const likeSelectors = [
      'div[aria-label="Thích"][role="button"][tabindex="0"]',
      'div[aria-label="Like"][role="button"][tabindex="0"]',
      'div[aria-label="Bày tỏ cảm xúc"][role="button"][tabindex="0"]',
      'div[aria-label="Thích"][role="button"]',
      'div[aria-label="Like"][role="button"]'
    ]

    for (const selector of likeSelectors) {
      console.log(`[Facebook] Đang thử selector: ${selector}`);
      
      if (await this.automationService.simulateHumanClick(page, selector)) {
         console.log('[Facebook] Đã click nút Like thành công!');
         return true;
      }
    }

    console.log('[Facebook] Không tìm thấy nút Like ở vùng hiển thị hiện tại. Tiến hành cuộn trang...');
    const viewport = page.viewportSize() || { width: 1280, height: 720 };
    await page.mouse.move(viewport.width / 2, viewport.height / 2);
    
    // Cuộn xuống liên tục 3 lần để chắc chắn kéo qua phần ảnh/video dài
    for (let i = 0; i < 3; i++) {
        await page.mouse.wheel(0, 600);
        await this.automationService.wait(1000);
        
        for (const selector of likeSelectors) {
          if (await this.automationService.simulateHumanClick(page, selector)) {
             console.log('[Facebook] Đã click nút Like thành công sau khi cuộn!');
             return true;
          }
        }
    }
    
    console.log('[Facebook] Thất bại: Không thể tìm thấy nút Like!');
    return false
  }

  private async clickReactionButton(page: Page, reactionType: string): Promise<boolean> {
    const reactionMap: Record<string, string> = {
      LOVE: 'Yêu thích', HAHA: 'Haha', WOW: 'Wow', SAD: 'Buồn', ANGRY: 'Phẫn nộ'
    }
    const label = reactionMap[reactionType] || 'Thích'

    let hovered = await this.automationService.simulateHumanClick(page, 'div[aria-label="Thích"][role="button"]', { index: 'last' })
    if (!hovered) {
       await this.automationService.simulateScroll(page, 2000)
       hovered = await this.automationService.simulateHumanClick(page, 'div[aria-label="Thích"][role="button"]', { index: 'last' })
    }
    if (!hovered) return false
    
    await this.automationService.wait(1500)
    return await this.automationService.simulateHumanClick(page, `div[aria-label="${label}"]`)
  }

  private async clickFollowButton(page: Page): Promise<boolean | string> {
    const followSelectors = ['div[aria-label="Theo dõi"]', 'div[aria-label="Follow"]', 'div[aria-label="Thêm bạn bè"]', 'div[aria-label="Add friend"]']
    for (const selector of followSelectors) {
      if (await this.automationService.simulateHumanClick(page, selector)) return true
    }

    await this.automationService.simulateScroll(page, 2000)
    for (const selector of followSelectors) {
      if (await this.automationService.simulateHumanClick(page, selector)) return true
    }
    return false
  }


  private async shareToGroup(page: Page, task: any, accountId: string = 'default', shouldStop?: () => boolean): Promise<boolean | string> {
    const campaignMeta = task.campaign?.metadata || {};
    const taskMeta = task.metadata || {};
    let groupIds: string[] = taskMeta.groupIds 
      || taskMeta.groups 
      || taskMeta.schedule?.groupIds 
      || campaignMeta.groupIds 
      || campaignMeta.groups 
      || campaignMeta.schedule?.groupIds 
      || (taskMeta.groupId ? [taskMeta.groupId] : []);
    
    if (!groupIds || groupIds.length === 0) {
      console.error('[Facebook] Không tìm thấy Link Nhóm trong Task Metadata!');
      return false;
    }

    const state = this.accountPageState[accountId];
    let successCount = 0;
    let sharesForCurrentPage = 0;
    const MAX_SHARES_PER_PAGE = 5;

    for (let i = 0; i < groupIds.length; i++) {
      if (shouldStop?.() || page.isClosed()) {
        console.log('[Facebook] Đã nhận lệnh dừng lịch trình Share Group.');
        return false;
      }
      if (sharesForCurrentPage >= MAX_SHARES_PER_PAGE) {
          console.log(`[Facebook] Đã share đủ ${MAX_SHARES_PER_PAGE} bài cho Page hiện tại. Tiến hành ĐỔI PAGE KHÁC ngay trong tab này...`);
          if (this.accountPageState[accountId]) {
              this.accountPageState[accountId].tasksDone = 999;
          }
          await page.goto('https://www.facebook.com/', { waitUntil: 'domcontentloaded' });
          await this.switchToPageContext(page, accountId);
          sharesForCurrentPage = 0;
      }

      let rawGroup = groupIds[i];
      
      if (!rawGroup.includes('facebook.com') && !/^\d+$/.test(rawGroup)) {
          console.log(`[Facebook] Phát hiện Từ khoá: ${rawGroup}. Đang càn quét tìm TẤT CẢ nhóm...`);
          const pageCount = state?.pageCount || 1;
          const MAX_POSTS_PER_PAGE = 5;
          const scanLimit = Math.max(MAX_POSTS_PER_PAGE, pageCount * MAX_POSTS_PER_PAGE);
          let foundUrls = await this.resolveKeywordToGroupUrls(page, rawGroup, scanLimit); 
          if (foundUrls.length > 0) {
              console.log(`[Facebook] 🔥 SIÊU CẤP: Đã quét được tổng cộng ${foundUrls.length} nhóm cho từ khoá "${rawGroup}"! Đang nhét toàn bộ vào hàng đợi...`);
              groupIds.splice(i, 1, ...foundUrls);
              rawGroup = groupIds[i];
          } else {
              console.log(`[Facebook] Không tìm thấy nhóm phù hợp (>= 10k thành viên) cho từ khoá: ${rawGroup}`);
              continue;
          }
      }
      
      const resolvedUrl = rawGroup;
      console.log(`\n[Facebook] --- Bắt đầu Share vào nhóm ${i + 1}/${groupIds.length}: ${resolvedUrl} ---`);
      
      try {
        // 1. Chạy thẳng vào link nhóm để lấy tên Nhóm và check Tham gia
        console.log(`[Facebook] Truy cập nhóm: ${resolvedUrl}`);
        await page.goto(resolvedUrl);
        await this.automationService.wait(5000);

        // KIỂM TRA BẢO MẬT: Nhóm này có ép tráo đổi về Nick chính không?
        if (state && state.mainAccountName) {
            console.log('[Facebook] Kiểm tra xem FB có lén lút tráo về Nick chính không...');
            const avatarMenu = page.locator('svg[aria-label="Trang cá nhân của bạn"], svg[aria-label="Your profile"], div[role="navigation"] svg').last();
            await avatarMenu.click({ force: true }).catch(() => {});
            await this.automationService.wait(1500);

            // Đọc tên đang active ở trên cùng menu
            const activeProfileLoc = page.locator('div[role="radio"][aria-checked="true"], div[role="menuitemradio"][aria-checked="true"]').first();
            if (await activeProfileLoc.count() > 0) {
                const activeName = await activeProfileLoc.textContent();
                if (activeName === state.mainAccountName) {
                    console.error(`[Facebook] CẢNH BÁO: Nhóm này không cho Page tham gia! FB đã tự động tráo về Nick chính (${activeName}). Bỏ qua nhóm này để bảo vệ Nick chính!`);
                    await page.keyboard.press('Escape');
                    // Phải quay về trang chủ để khôi phục lại thân phận Page cho các nhóm tiếp theo
                    await page.goto('https://www.facebook.com/');
                    await this.switchToPageContext(page, accountId);
                    continue; // Bỏ qua nhóm này
                }
            }
            await page.keyboard.press('Escape'); // Đóng menu an toàn
            await this.automationService.wait(1000);
        }

        // Lấy tên nhóm từ tiêu đề trang hoặc thẻ h1 hiển thị
        let groupName = 'Nhóm';
        try {
            const titleText = await page.title();
            if (titleText) {
                groupName = titleText.replace(/^\([^)]+\)\s*/, '').replace(/\s*\|\s*Facebook$/, '').trim();
            }
            if (groupName === 'Nhóm' || groupName === 'Facebook') {
                const h1s = await page.$$('h1');
                for (const h1 of h1s) {
                    if (await h1.isVisible()) {
                        const text = await h1.textContent();
                        if (text) {
                            groupName = text.trim();
                            break;
                        }
                    }
                }
            }
        } catch(e) {
            console.error('[Facebook] Không lấy được tên nhóm, dùng mặc định:', e);
        }
        console.log(`[Facebook] Nhận diện tên nhóm: ${groupName}`);

        // 2. Kiểm tra trạng thái tham gia nhóm dựa trên thứ tự DOM (Nút của nhóm chính luôn nằm trên cùng)
        console.log('[Facebook] Đang kiểm tra trạng thái tham gia Nhóm...');
        const membershipState = await page.evaluate(() => {
          const btns = Array.from(document.querySelectorAll('div[role="button"]'));
          for (const btn of btns) {
            const aria = (btn.getAttribute('aria-label') || '').toLowerCase();
            const txt = (btn.textContent || '').toLowerCase();
            if (aria === 'đã tham gia' || aria === 'joined' || txt === 'đã tham gia' || txt === 'joined') return 'JOINED';
            if (aria === 'hủy yêu cầu' || aria === 'cancel request' || txt === 'hủy yêu cầu' || txt === 'cancel request') return 'PENDING';
            if (aria === 'tham gia nhóm' || aria === 'join group' || aria === 'join' || txt === 'tham gia nhóm' || txt === 'join group') return 'NOT_JOINED';
          }
          return 'UNKNOWN';
        });

        if (membershipState === 'PENDING') {
          console.log('[Facebook] Đang ở trạng thái chờ duyệt! Sẽ vẫn thử share...');
        }

        if (membershipState === 'NOT_JOINED' || membershipState === 'UNKNOWN') {
          console.log('[Facebook] Xác nhận chưa tham gia nhóm. Tìm và bấm nút Tham gia...');
          
          const joinBtnLoc = page
            .locator('div[role="button"], span[role="button"], button')
            .filter({ hasText: /^\s*(?:Tham gia nhóm|Join group)\s*$/i })
            .first();
          const clickedJoin = await humanClick(joinBtnLoc);

          if (clickedJoin) {
            console.log('[Facebook] Đã bấm Tham gia nhóm. Chờ modal câu hỏi (nếu có)...');
            await sleep(randomInt(2400, 3800));
            
            const hasModal = await page.$('div[aria-label="Trả lời câu hỏi"], div[aria-label="Answer questions"], div[aria-label="Membership questions"]');
            if (hasModal) {
               console.log('[Facebook] Nhóm yêu cầu trả lời câu hỏi. Trả lời tự nhiên...');
               const firstCheckbox = page.locator('div[role="dialog"] div[role="checkbox"], div[role="dialog"] div[role="radio"]').first();
               if (await firstCheckbox.isVisible({ timeout: 1000 }).catch(() => false)) {
                 await humanClick(firstCheckbox);
                 await sleep(randomInt(450, 900));
               }
               const textareas = page.locator('div[role="dialog"] textarea:visible');
               const taCount = await textareas.count().catch(() => 0);
               for (let ti = 0; ti < taCount; ti++) {
                 if (await humanClick(textareas.nth(ti))) {
                   await sleep(randomInt(300, 650));
                   await humanType(page, 'Đồng ý');
                   await sleep(randomInt(450, 900));
                 }
               }
               const submitModalBtn = page.locator('div[role="dialog"] div[aria-label="Gửi"], div[role="dialog"] div[aria-label="Submit"]').last();
               if (!(await humanClick(submitModalBtn))) {
                 await this.automationService.simulateHumanClick(page, 'div[aria-label="Gửi"], div[aria-label="Submit"]');
               }
            }
            console.log('[Facebook] Xử lý xong Tham gia nhóm. Sẽ tiếp tục share...');
          }
        } else {
          console.log('[Facebook] Xác nhận đã là thành viên của Nhóm!');
        }

        // 3. Đã là thành viên -> Mở bài viết gốc
        const postUrl = task.campaign?.targetUrl || task.targetUrl;
        console.log(`[Facebook] Đã tham gia nhóm. Chuyển sang bài viết: ${postUrl}`);
        if (postUrl) {
          await page.goto(postUrl);
          await this.automationService.wait(6000);
        }

        // 4. Bấm nút Chia sẻ ở bài viết
        console.log('[Facebook] Cuộn thông minh để tải thanh Action Bar (chống Virtualization)...');
        let foundLike = false;
        
        for (let s = 0; s < 10; s++) { // Tối đa 10 lần cuộn
            // Xác định container hiện tại (modal hoặc body)
            const dialogsLoc = page.locator('div[role="dialog"]');
            const dialogCount = await dialogsLoc.count();
            const containerLocator = dialogCount > 0 ? dialogsLoc.nth(dialogCount - 1) : page.locator('body');

            // Tìm nút Like trong phạm vi container hiện tại
            const likeSelectors = [
                'div[aria-label="Thích"][role="button"]',
                'div[aria-label="Like"][role="button"]',
                'div[aria-label="Bày tỏ cảm xúc"][role="button"]'
            ];
            
            for (const selector of likeSelectors) {
                try {
                    // Sửa lỗi: Lấy nút Like ĐẦU TIÊN (của bài viết chính), thay vì nút Cuối cùng (của bình luận)
                    const target = containerLocator.locator(selector).first(); 
                    const isVisible = await target.isVisible();
                    if (isVisible) {
                        await target.scrollIntoViewIfNeeded();
                        console.log(`[Facebook] Đã cuộn màn hình tới thanh Action Bar thành công ở vòng lặp ${s + 1}!`);
                        foundLike = true;
                        break;
                    }
                } catch(e) {}
            }
            
            if (foundLike) {
                await this.automationService.wait(1500);
                break;
            }
            
            // Nếu chưa thấy, cuộn xuống thêm 800px
            const viewport = page.viewportSize() || { width: 1280, height: 720 };
            await page.mouse.move(viewport.width / 2, viewport.height / 2);
            await page.mouse.wheel(0, 800);
            await this.automationService.wait(1000);
        }

        // Kiểm tra xem đây có phải là Reels / Video hoặc bài viết có nút Chia sẻ rõ ràng không
        const isReelsOrVideo = page.url().includes('/reel') || page.url().includes('/watch') || page.url().includes('/videos/');
        if (isReelsOrVideo) {
          console.log('[Facebook] Phát hiện giao diện Reels/Video! Đang tìm nút Chia sẻ của Reels/Video...');
        }

        // Ưu tiên 1: Tìm trực tiếp nút Chia sẻ / Share của Reels hoặc Post thông thường
        const directShareSelectors = [
          'div[aria-label="Chia sẻ"][role="button"]',
          'div[aria-label="Share"][role="button"]',
          'div[aria-label="Chia sẻ ngay"][role="button"]',
          'div[aria-label="Gửi"][role="button"]',
          'div[role="button"]:has(span:text-is("Chia sẻ"))',
          'div[role="button"]:has(span:text-is("Share"))',
          // Reels vertical action bar buttons
          'div[aria-label*="Chia sẻ"][role="button"]',
          'div[aria-label*="Share"][role="button"]',
        ];

        let clickedShare = false;

        for (const selector of directShareSelectors) {
          try {
            const locators = await page.locator(selector).all();
            for (const loc of locators) {
              if (await loc.isVisible()) {
                console.log(`[Facebook] Tìm thấy nút Chia sẻ trực tiếp qua selector: ${selector}`);
                await loc.scrollIntoViewIfNeeded();
                await this.automationService.wait(500);
                await loc.click({ force: true });
                await this.automationService.wait(1500);

                const opened = await page.evaluate(() => {
                  const docText = document.body.innerText.toLowerCase();
                  return docText.includes('nhóm') || 
                         docText.includes('group') ||
                         docText.includes('chia sẻ ngay') || 
                         docText.includes('share now') ||
                         docText.includes('chia sẻ lên') ||
                         docText.includes('share to');
                });

                if (opened) {
                  console.log('[Facebook] Đã mở thành công menu Chia sẻ (Reels/Post)!');
                  clickedShare = true;
                  break;
                }
              }
            }
            if (clickedShare) break;
          } catch (e) {}
        }

        // Ưu tiên 2 (Fallback cho Post thông thường): Dùng thuật toán Action Bar + Đọc Tooltip
        if (!clickedShare) {
          console.log('[Facebook] Nút chia sẻ trực tiếp chưa mở menu, chuyển sang thuật toán Action Bar + Tooltip...');
        
        for (let attempt = 0; attempt < 3; attempt++) {
            try {
                const actionBtns = await page.evaluate(() => {
                    const dialogs = document.querySelectorAll('div[role="dialog"]');
                    const articles = document.querySelectorAll('div[role="article"]');
                    
                    let container: HTMLElement = document.body;
                    if (dialogs.length > 0) {
                        container = dialogs[dialogs.length - 1] as HTMLElement;
                    } else if (articles.length > 0) {
                        container = articles[0] as HTMLElement;
                    }

                    const btns = Array.from(container.querySelectorAll('div[role="button"], span[role="button"]'));
                        
                    const rows: {y: number, buttons: Element[]}[] = [];
                    for (const btn of btns) {
                        const r = btn.getBoundingClientRect();
                        if (r.width === 0 || r.height === 0 || r.y < 60) continue; 
                        
                        let foundRow: {y: number, buttons: Element[]} | null = null;
                        for (const row of rows) {
                            if (Math.abs(row.y - r.y) < 20) { 
                                foundRow = row;
                                break;
                            }
                        }
                        
                        if (foundRow) {
                            foundRow.buttons.push(btn);
                        } else {
                            rows.push({ y: r.y, buttons: [btn] });
                        }
                    }
                    
                    const validRows = rows.filter(r => r.buttons.length >= 2);
                    
                    if (validRows.length > 0) {
                        validRows.sort((a, b) => a.y - b.y);
                        const targetRow = validRows[0];
                        targetRow.buttons.sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left);
                        
                        return targetRow.buttons.map(b => {
                            const r = b.getBoundingClientRect();
                            return { x: r.left + r.width / 2, y: r.top + r.height / 2, left: r.left };
                        });
                    }
                    return null;
                });
                
                if (actionBtns && actionBtns.length > 0) {
                    console.log(`[Facebook] Tìm thấy thanh Action Bar với ${actionBtns.length} nút.`);
                    let foundTooltip = false;
                    
                    for (let j = actionBtns.length - 1; j >= 0; j--) {
                        const btn = actionBtns[j];
                        await page.mouse.move(btn.x, btn.y);
                        await this.automationService.wait(800);
                        
                        const tooltipText = await page.evaluate(() => {
                            const tooltips = Array.from(document.querySelectorAll('[role="tooltip"]'));
                            return tooltips.map(t => (t.textContent || '').toLowerCase()).join(' ');
                        });
                        
                        if (tooltipText.includes('chia sẻ') || tooltipText.includes('share') || tooltipText.includes('gửi')) {
                            console.log(`[Facebook] Phát hiện Tooltip Chia sẻ tại nút thứ ${j+1}`);
                            await page.mouse.click(btn.x, btn.y);
                            clickedShare = true;
                            foundTooltip = true;
                            break;
                        }
                    }
                    
                    if (!foundTooltip) {
                        console.log('[Facebook] Không bắt được Tooltip, kích hoạt thuật toán Phân tích Khoảng trống...');
                        let targetIndex = actionBtns.length - 1;
                        
                        if (actionBtns.length >= 4) {
                            for (let j = 0; j < actionBtns.length - 1; j++) {
                                if (actionBtns[j+1].left - actionBtns[j].left > 150) {
                                    targetIndex = j;
                                    break;
                                }
                            }
                        }
                        
                        console.log(`[Facebook] Click dự phòng vào nút thứ ${targetIndex + 1}`);
                        const fallbackBtn = actionBtns[targetIndex];
                        await page.mouse.move(fallbackBtn.x, fallbackBtn.y);
                        await page.mouse.click(fallbackBtn.x, fallbackBtn.y);
                        clickedShare = true;
                    }
                } else {
                    console.error('[Facebook] Không tìm thấy Action Bar!');
                }
                
            } catch (e) {
                console.error('[Facebook] Lỗi khi xử lý click nút Share:', e);
            }

            if (clickedShare) {
                await this.automationService.wait(1500);
                const menuVisible = await page.evaluate(() => {
                    const docText = document.body.innerText.toLowerCase();
                    return docText.includes('chia sẻ ngay') || 
                           docText.includes('share now') ||
                           docText.includes('chia sẻ lên') ||
                           docText.includes('share to');
                });
                
                if (menuVisible) {
                    console.log('[Facebook] Đã mở thành công menu Chia sẻ!');
                    break;
                } else {
                    console.log('[Facebook] Menu Chia sẻ chưa mở. Nhấn Escape và thử lại...');
                    await page.keyboard.press('Escape');
                    await this.automationService.wait(1000);
                    clickedShare = false;
                }
            }
            
            await this.automationService.wait(2000);
          }
        }

        if (!clickedShare) {
          console.error('[Facebook] Không tìm thấy nút Chia sẻ ở bài viết! Bỏ qua nhóm này.');
          continue; // Skip to next group
        }

        await this.automationService.wait(3000);

        // 5. Bấm vào "Nhóm" (Group) trong Menu chia sẻ bằng Playwright Locator
        console.log('[Facebook] Chọn Chia sẻ lên Nhóm...');
        let clickedGroupOption = false;
        const groupLocators = [
            page.getByRole('dialog').getByText('Chia sẻ lên nhóm', { exact: false }),
            page.getByRole('dialog').getByText('Share to a group', { exact: false }),
            page.getByRole('dialog').getByText('Nhóm', { exact: true }),
            page.getByRole('dialog').getByText('Group', { exact: true }),
            page.locator('div[role="dialog"] div[role="button"]:has-text("Nhóm"), div[role="dialog"] div[role="button"]:has-text("Group")'),
            page.locator('div[role="menuitem"]:has-text("Nhóm"), div[role="menuitem"]:has-text("Group")'),
            page.locator('div[aria-label*="Chia sẻ lên nhóm"], div[aria-label*="Share to a group"]'),
            page.getByText('Chia sẻ lên nhóm', { exact: false }).last(),
            page.getByText('Share to a group', { exact: false }).last(),
            page.getByText('Nhóm', { exact: true }).last(),
            page.getByText('Group', { exact: true }).last()
        ];

        for (const locator of groupLocators) {
            try {
                if (await locator.count() > 0) {
                    const target = locator.last();
                    await target.hover();
                    await target.click({ force: true });
                    clickedGroupOption = true;
                    break;
                }
            } catch(e) {}
        }

        if (!clickedGroupOption) {
          console.error('[Facebook] Không tìm thấy tuỳ chọn "Nhóm" trong menu chia sẻ! Bỏ qua nhóm này.');
          continue;
        }

        await this.automationService.wait(4000);

        // 6. Tìm nhóm và chọn
        console.log(`[Facebook] Tìm kiếm nhóm: ${groupName}`);
        const searchInputs = [
          'input[aria-label="Tìm kiếm nhóm"]',
          'input[placeholder="Tìm kiếm nhóm"]',
          'input[aria-label="Search for groups"]',
          'input[placeholder="Search for groups"]',
          // Fallback: bất kỳ input type=search nào trong dialog
          'div[role="dialog"] input[type="search"]',
          'div[role="dialog"] input[type="text"]'
        ];

        let typedSearch = false;
        for (const selector of searchInputs) {
          const inputLoc = page.locator(selector).first();
          if (await humanClick(inputLoc)) {
            await sleep(randomInt(280, 560));
            await humanType(page, groupName);
            typedSearch = true;
            break;
          }
        }

        if (!typedSearch) {
          console.error('[Facebook] Không tìm thấy ô Tìm kiếm nhóm! Bỏ qua nhóm này.');
          continue;
        }

        await sleep(randomInt(3000, 4600));

        // 7. Bấm vào kết quả tìm kiếm đầu tiên (danh sách nhóm)
        console.log('[Facebook] Bấm chọn nhóm đầu tiên trong kết quả tìm kiếm...');
        const resultItemSelector = `span:has-text("${groupName}")`;
        const resultLoc = page.locator(resultItemSelector).last();
        if (await humanClick(resultLoc)) {
           // clicked naturally
        } else {
           console.log('[Facebook] Không tìm thấy nhóm trong danh sách kết quả, có thể do chưa duyệt hoặc bị lỗi hiển thị. Bỏ qua nhóm này.');
           continue;
        }

        await this.automationService.wait(3000);

        // 8. Bấm Đăng bài (Post)
        console.log('[Facebook] Kiểm tra xem nhóm có Yêu cầu phê duyệt không...');
        const isApprovalRequired = await page.evaluate(() => {
            const dialogs = Array.from(document.querySelectorAll('div[role="dialog"]'));
            if (dialogs.length > 0) {
                const text = dialogs[dialogs.length - 1].textContent?.toLowerCase() || '';
                return text.includes('phê duyệt') || text.includes('quản trị viên') || text.includes('admin') || text.includes('approval');
            }
            return false;
        });

        if (isApprovalRequired) {
            console.log(`[Facebook] ⚠️ BỎ QUA: Nhóm "${groupName}" yêu cầu Quản trị viên phê duyệt bài viết! Đưa vào Danh sách đen...`);
            if (this.store) {
                 this.store.addToGroupBlacklist(resolvedUrl);
            }
            await page.keyboard.press('Escape');
            await this.automationService.wait(1000);
            await page.keyboard.press('Escape'); // Nhấn 2 lần cho chắc chắn đóng
            continue; // Chuyển sang nhóm tiếp theo
        }

        console.log('[Facebook] Nhóm mở (Đăng ngay).');

        // CHỨC NĂNG: Xử lý nội dung (Spintax) và kiểm tra từ khoá cấm
        if (task.metadata?.content) {
            let contentStr = task.metadata.content;
            
            // Xử lý Spintax (Nội dung A | Nội dung B | Nội dung C)
            if (contentStr.includes('|')) {
                const parts = contentStr.split('|').map((p: string) => p.trim()).filter((p: string) => p.length > 0);
                if (parts.length > 0) {
                    contentStr = parts[Math.floor(Math.random() * parts.length)];
                }
            }

            // Từ khoá cấm chuẩn Production (Dựa trên chính sách Facebook và kinh nghiệm chạy Ads/Spam)
            const forbiddenWords = [
                // 1. Cờ bạc, Tài xỉu, Lô đề
                'tài xỉu', 'đánh bạc', 'cá độ', 'lô đề', 'soi cầu', 'kubet', 'sunwin', 'baccarat', 'game bài',
                // 2. Tín dụng đen, Vay nặng lãi
                'vay nặng lãi', 'bốc bát họ', 'cầm đồ', 'vay không thế chấp', 'giải ngân nhanh', 'đòi nợ',
                // 3. 18+, Nhạy cảm
                'gái gọi', 'sugar baby', 'sugar daddy', 'kích dục', 'thuốc kích dục', '18+', 'sextoy', 'đồ chơi tình dục',
                // 4. Hàng giả, Hàng nhái, Vi phạm bản quyền
                'hàng fake', 'super fake', 'rep 1:1', 'hàng nhái', 'fake loại 1',
                // 5. Y tế, Thuốc (Cam kết quá đáng)
                'thuốc giảm cân', 'giảm mỡ nhanh', 'chữa bách bệnh', 'cam kết khỏi bệnh 100%', 'thuốc cường dương', 'trị dứt điểm',
                // 6. Vũ khí, Chất kích thích
                'súng', 'đạn', 'dao găm', 'mã tấu', 'thuốc lá', 'vape', 'pod', 'ma tuý', 'cần sa', 'shisha',
                // 7. Lừa đảo, Đa cấp, Scam
                'việc nhẹ lương cao', 'cam kết sinh lời', 'đầu tư lợi nhuận khủng', 'kiếm tiền tại nhà dễ dàng', 'đa cấp',
                // 8. Tương tác giả mạo
                'tăng like', 'mua follow', 'hack like', 'hack sub'
            ];
            
            const hasForbidden = forbiddenWords.some(w => contentStr.toLowerCase().includes(w.toLowerCase()));
            
            if (hasForbidden) {
                console.log(`[Facebook] ⚠️ Nội dung chứa từ khoá nhạy cảm/bị cấm! Bỏ qua nhóm này để bảo vệ tài khoản.`);
                await page.keyboard.press('Escape');
                await this.automationService.wait(1000);
                await page.keyboard.press('Escape');
                continue;
            }

            console.log(`[Facebook] Nhập nội dung chia sẻ: ${contentStr.substring(0, 50)}...`);
            // Tìm ô nhập text
            const textLocators = [
                'div[role="textbox"][aria-label*="Hãy nói gì đó"]',
                'div[role="textbox"][aria-label*="Say something"]',
                'div[role="textbox"][aria-label*="viết"]',
                'div[role="textbox"][aria-label*="write"]',
                'div[role="textbox"][aria-label*="Write"]',
                // Fallback: textbox bất kỳ trong dialog
                'div[role="dialog"] div[role="textbox"]',
                'div[role="dialog"] div[contenteditable="true"]'
            ];
            
            let typed = false;
            for (const tLoc of textLocators) {
                const box = page.locator(tLoc).first();
                if (await box.isVisible().catch(() => false)) {
                    await box.click();
                    await this.automationService.wait(500);
                    // Dùng type thay vì insertText để giả lập gõ phím từng chữ (tránh lỗi React DraftJS của FB không nhận diện được chữ dẫn tới lỗi đăng)
                    await page.keyboard.insertText(contentStr);
                    await this.automationService.wait(2000);
                    typed = true;
                    break;
                }
            }
            if (!typed) {
                console.log('[Facebook] Không tìm thấy ô nhập nội dung, sẽ chia sẻ không có nội dung.');
            }
        }

        console.log('[Facebook] Bấm nút Đăng để hoàn tất chia sẻ...');
        const postSelectors = [
          'div[aria-label="Đăng"][role="button"]',
          'div[aria-label="Post"][role="button"]',
          'div[aria-label="Đăng bài"][role="button"]',
          'div[aria-label="Publish"][role="button"]',
          'div[role="dialog"] div[role="button"]:has-text("Đăng")',
          'div[role="dialog"] div[role="button"]:has-text("Post")',
          'div[role="dialog"] div[role="button"]:has-text("Publish")'
        ];

        let posted = false;
        for (const selector of postSelectors) {
          const btn = await page.$(selector);
          if (btn) {
            const isDisabled = await btn.getAttribute('aria-disabled');
            if (isDisabled === 'true') continue;
            
            // Sếp bảo chậm lại: Thêm delay ngẫu nhiên 2-4 giây trước khi bấm Đăng để giả lập người thật đang đọc lại bài
            await this.automationService.wait(2000 + Math.random() * 2000);
            
            if (await this.automationService.simulateHumanClick(page, selector)) {
               // Chờ 3 giây để xem Facebook có phun ra cái bảng đen báo lỗi không
               await this.automationService.wait(3000);

               // Kiểm tra thông báo cấm đăng/hạn chế
               const isRestricted = await page.evaluate(() => {
                   const texts = Array.from(document.querySelectorAll('span, div')).map(el => (el.textContent || '').toLowerCase());
                   return texts.some(t => 
                     t.includes('bạn bị hạn chế') || 
                     t.includes('hiện tại đang cấm đăng') ||
                     t.includes('không thể đăng') ||
                     t.includes("can't post right now") ||
                     t.includes('hành động của bạn bị hạn chế') ||
                     t.includes('you are restricted') ||
                     t.includes("you're restricted")
                   );
               });

               if (isRestricted) {
                   console.error('[Facebook] 🚨 Phát hiện thông báo cấm đăng/hạn chế từ Facebook để tránh spam!');
                   return 'RESTRICTED';
               }
               
               const errorToast = page.locator('span, div').filter({ hasText: /Đã xảy ra lỗi/i }).first();
               if (await errorToast.isVisible().catch(() => false)) {
                   console.log('[Facebook] ⚠️ Phát hiện lỗi "Đã xảy ra lỗi kỹ thuật" từ Facebook! Chờ 5 giây và thử bấm Đăng lại lần 2...');
                   await this.automationService.wait(5000);
                   
                   // Thử bấm lại nút Đăng
                   await this.automationService.simulateHumanClick(page, selector);
                   await this.automationService.wait(4000);
                   
                   if (await errorToast.isVisible().catch(() => false)) {
                       console.log('[Facebook] ❌ Lỗi vẫn ngoan cố xuất hiện! Bỏ qua nhóm này.');
                       await page.keyboard.press('Escape');
                       await this.automationService.wait(1000);
                       await page.keyboard.press('Escape');
                       break; // Bỏ qua, không tính là thành công
                   }
               }

               console.log(`[Facebook] Chia sẻ thành công nhóm ${resolvedUrl}!`);
               successCount++;
               posted = true;
               await this.automationService.wait(5000);
               break;
            }
          }
        }

        if (!posted) {
            console.log('[Facebook] Không thể bấm nút Đăng (có thể nút bị mờ).');
        }

      } catch (e) {
        console.error(`[Facebook] Lỗi không xác định khi share nhóm ${rawGroup}:`, e);
      }

      sharesForCurrentPage++; // Tăng biến đếm bất kể thành công hay thất bại để bảo vệ nick

      // 9. CHẾ ĐỘ LUÂN PHIÊN: Cứ sau 3 bài share thì tranh thủ lướt quét săn khách (nếu tab Săn Khách đang bật)
      if (this.scannerService && this.scannerService.scanQuicklyWithPage && (i + 1) % 3 === 0 && i < groupIds.length - 1) {
          try {
              console.log('[Facebook] 🔄 Kích hoạt chế độ LUÂN PHIÊN: Tạm dừng share, tranh thủ lướt nhóm săn khách...');
              await this.scannerService.scanQuicklyWithPage(page, 2);
              console.log('[Facebook] 🔄 Quét săn khách xong một vòng! Tiếp tục luồng chia sẻ bài viết...');
          } catch (scanErr) {
              console.warn('[Facebook] Lỗi trong lượt quét săn khách luân phiên:', scanErr);
          }
      }

      // 10. NHỊP NGHỈ VÀ NUÔI NICK TRƯỚC KHI SHARE NHÓM TIẾP THEO
      if (i < groupIds.length - 1) {
          const delaySecs = 30 + Math.random() * 30; // 30 đến 60 giây
          console.log(`[Facebook] 🛑 Tạm nghỉ ${delaySecs.toFixed(0)} giây và lướt Newfeed để giả lập người thật trước khi share tiếp...`);
          
          await page.goto('https://www.facebook.com/');
          await this.automationService.wait(3000 + Math.random() * 2000);
          
          const scrollCount = 2 + Math.floor(Math.random() * 2); // Cuộn 2-3 lần
          for (let s = 0; s < scrollCount; s++) {
            await this.automationService.simulateScroll(page, 1500);
            await this.automationService.wait(5000 + Math.random() * 5000); // Đợi 5-10s mỗi lần cuộn
          }
      }
    }

    console.log(`[Facebook] --- Hoàn tất Share Group Batch. Thành công: ${successCount}/${groupIds.length} ---`);
    return successCount > 0;
  }

  private async resolveKeywordToGroupUrls(page: Page, keyword: string, maxResults: number = 9999): Promise<string[]> {
    if (keyword === '[NHÓM_ĐÃ_THAM_GIA]') {
      console.log(`[Facebook] 🔎 Đang lấy danh sách các nhóm đã tham gia...`);
      await page.goto('https://www.facebook.com/groups/joins/?nav_source=tab');
      await this.automationService.wait(5000);
      const reservedSegments = ['joins', 'discover', 'feed', 'create', 'notifications', 'requests', 'search', 'category', 'you'];
      const joinedGroups = new Set<string>();
      let noNewCount = 0;
      for (let s = 0; s < 40 && noNewCount < 3; s++) {
        const hrefs = await page.evaluate(() =>
          Array.from(document.querySelectorAll('a[href*="/groups/"]')).map(a => (a as HTMLAnchorElement).href)
        );
        const before = joinedGroups.size;
        for (const href of hrefs) {
          const match = href.match(/^https:\/\/(?:www|web|m)\.facebook\.com\/groups\/([^/?#]+)/);
          if (!match || reservedSegments.includes(match[1])) continue;
          joinedGroups.add(`https://www.facebook.com/groups/${match[1]}`);
        }
        noNewCount = joinedGroups.size === before ? noNewCount + 1 : 0;
        await page.mouse.wheel(0, 1500);
        await this.automationService.wait(1500 + Math.random() * 1000);
      }
      console.log(`[Facebook] ✅ Đã lấy được ${joinedGroups.size} nhóm đã tham gia.`);
      return [...joinedGroups];
    }

    if (keyword.includes('facebook.com')) return [keyword];
    if (/^\d+$/.test(keyword)) return [`https://www.facebook.com/groups/${keyword}`];
    
    console.log(`[Facebook] Tìm nhóm cho từ khoá: ${keyword}... (Càn quét toàn bộ kết quả)`);
    await page.goto(`https://www.facebook.com/groups/search/groups/?q=${encodeURIComponent(keyword)}`);
    await this.automationService.wait(3000); 
    
    // Wait for at least one group link to appear, or timeout
    try {
        await page.waitForSelector('a[href*="/groups/"]', { timeout: 8000 });
    } catch(e) {
        console.log(`[Facebook] ⚠️ Không tìm thấy kết quả tìm kiếm nào cho từ khoá: ${keyword}`);
        return [];
    }

    const validGroups = new Set<string>();
    let noNewGroupsCount = 0;
    
    for (let s = 0; s < 50; s++) { // Cuộn tối đa 50 lần
        if (page.isClosed()) break;
        const urls = await page.evaluate(() => {
            const links = Array.from(document.querySelectorAll('a[href*="/groups/"]'));
            const reserved = new Set(['search', 'discover', 'feed', 'joins', 'create', 'category', 'notifications', 'requests', 'you']);
            const found: string[] = [];
            for (const link of links) {
                const rawHref = (link as HTMLAnchorElement).href || link.getAttribute('href') || '';
                const groupMatch = rawHref.match(/\/groups\/([a-zA-Z0-9._-]+)/i);
                if (!groupMatch) continue;
                const slug = groupMatch[1];
                if (!slug || reserved.has(slug.toLowerCase())) continue;

                let parent = link.parentElement;
                let text = '';
                let foundParent: HTMLElement | null = null;
                for (let i = 0; i < 8; i++) {
                    if (!parent) break;
                    const pText = parent.textContent || '';
                    if (pText.toLowerCase().includes('thành viên') || pText.toLowerCase().includes('members') || pText.toLowerCase().includes('người')) {
                        text = pText;
                        foundParent = parent;
                        break;
                    }
                    parent = parent.parentElement;
                }
                
                if (foundParent) {
                    const match = text.match(/([\d,.]+)\s*(K|M|N|triệu|tr|t)?\+?\s*(members|thành viên|người)/i);
                    if (match) {
                        let numStr = match[1];
                        let num = 0;
                        const unit = match[2]?.toUpperCase();
                        if (!unit) {
                            numStr = numStr.replace(/[.,]/g, '');
                            num = parseInt(numStr) || 0;
                        } else {
                            numStr = numStr.replace(/,/g, '.');
                            num = parseFloat(numStr) || 0;
                            if (unit === 'K' || unit === 'N') num *= 1000;
                            else if (unit === 'M' || unit === 'TRIỆU' || unit === 'TR' || unit === 'T') num *= 1000000;
                        }
                        
                        if (num >= 10000) {
                            found.push(`https://www.facebook.com/groups/${slug}`);
                        }
                    }
                }
            }
            return found;
        });

        let addedNew = false;
        const blacklist = this.store?.getGroupBlacklist() || [];
        for (const url of urls) {
            if (blacklist.some(b => url.includes(b) || b.includes(url))) continue;
            if (this.store?.isGroupInCooldown(url, GROUP_POST_COOLDOWN_MS)) continue;
            if (!validGroups.has(url)) {
                validGroups.add(url);
                addedNew = true;
            }
        }

        if (validGroups.size >= maxResults) break;

        if (addedNew) {
            noNewGroupsCount = 0;
            console.log(`[Facebook] Đã quét được ${validGroups.size} nhóm... Cuộn tiếp!`);
        } else {
            noNewGroupsCount++;
            if (noNewGroupsCount >= 3) {
                console.log(`[Facebook] Hết nhóm mới để lấy (hoặc đã đến cuối trang). Dừng quét.`);
                break; // 3 lần cuộn không ra nhóm mới thì dừng
            }
        }

        await this.automationService.simulateScroll(page, 1500);
        await this.automationService.wait(1500 + Math.random() * 1000); 
    }

    return Array.from(validGroups);
  }

  private async autoJoinGroups(page: Page, keywords: string): Promise<void> {
    try {
      if (!keywords || keywords.trim() === '') return;
      const kwList = keywords.split(',').map(k => k.trim()).filter(k => k.length > 0);
      if (kwList.length === 0) return;
      
      const randomKeyword = kwList[Math.floor(Math.random() * kwList.length)];
      console.log(`[Facebook Nurturing] Bắt đầu tìm và xin vào nhóm với từ khoá: "${randomKeyword}"`);
      
      await page.goto(`https://www.facebook.com/groups/search/groups/?q=${encodeURIComponent(randomKeyword)}`);
      await this.automationService.wait(5000 + Math.random() * 3000);
      
      // Cuộn để load thêm nhóm
      await this.automationService.simulateScroll(page, 1000);
      await this.automationService.wait(3000);
      
      // Lấy tất cả các thẻ nhóm
      const urls = await page.evaluate(() => {
          const links = Array.from(document.querySelectorAll('a[href*="/groups/"]'));
          const validGroups: string[] = [];
          
          for (const link of links) {
              const href = link.getAttribute('href') || '';
              if (!href.includes('/groups/') || href.includes('/search/') || href.includes('/discover/') || href.includes('/feed/')) continue;
              
              let parent = link.parentElement;
              let text = '';
              let foundParent: HTMLElement | null = null;
              
              for (let i = 0; i < 8; i++) {
                  if (!parent) break;
                  const pText = parent.textContent || '';
                  if (pText.toLowerCase().includes('thành viên') || pText.toLowerCase().includes('members') || pText.toLowerCase().includes('người')) {
                      text = pText;
                      foundParent = parent;
                      break;
                  }
                  parent = parent.parentElement;
              }
              
              if (foundParent) {
                  const match = text.match(/([\d,.]+)\s*(K|M|N|triệu|tr)?\s*(members|thành viên|người)/i);
                  if (match) {
                      let numStr = match[1].replace(/,/g, '.');
                      let num = parseFloat(numStr);
                      const unit = match[2]?.toUpperCase();
                      if (unit === 'K' || unit === 'N') num *= 1000;
                      else if (unit === 'M' || unit === 'TRIỆU' || unit === 'TR') num *= 1000000;
                      
                      if (num >= 10000) {
                          const cleanUrl = href.split('?')[0];
                          if (!validGroups.includes(cleanUrl)) {
                              validGroups.push(cleanUrl);
                          }
                      }
                  }
              }
          }
          return validGroups;
      });

      console.log(`[Facebook Nurturing] Tìm thấy ${urls.length} nhóm, tiến hành lọc...`);
      
      let joinedCount = 0;
      const blacklist = this.store?.getGroupBlacklist() || [];

      for (let i = 0; i < urls.length; i++) {
        if (joinedCount >= 2) break; // Tối đa tham gia 2 nhóm 1 lần nuôi
        
        const cleanUrl = urls[i];
        if (blacklist.some(b => cleanUrl.includes(b) || b.includes(cleanUrl))) {
            console.log(`[Facebook Nurturing] 🚫 Bỏ qua nhóm đã nằm trong Danh sách đen: ${cleanUrl}`);
            continue;
        }
        
        console.log(`[Facebook Nurturing] Đang mở nhóm: ${cleanUrl}`);
        await page.goto(cleanUrl, { waitUntil: 'domcontentloaded' });
        await this.automationService.wait(3000);

        // Tìm nút Join/Tham gia
        const joinBtn = page.locator('div[role="button"]:has-text("Tham gia"), div[role="button"]:has-text("Join")').first();
        const btnCount = await joinBtn.count();
        if (btnCount > 0) {
              const btnText = await joinBtn.textContent();
              console.log(`[Facebook Nurturing] Đã mở nhóm mục tiêu. Bấm nút: ${btnText}`);
              await joinBtn.click();
              await this.automationService.wait(4000 + Math.random() * 2000);
              joinedCount++;
              
              const closeBtn = page.locator('div[aria-label="Đóng"], div[aria-label="Close"]').first();
              if (await closeBtn.count() > 0) {
                await closeBtn.click();
                await this.automationService.wait(2000);
              }
        }
      }
      
      console.log(`[Facebook Nurturing] Hoàn tất xin vào ${joinedCount} nhóm.`);
    } catch (e) {
      console.error('[Facebook Nurturing] Lỗi khi tự động xin vào nhóm:', e);
    }
  }

  async performNurturing(_page: Page, _settings?: any): Promise<boolean> {
    console.log('[Facebook Nurturing] Tính năng nuôi nick tự động đã tắt hoàn toàn theo yêu cầu.');
    return true;
  }

  private async postToGroup(page: Page, task: any, accountId: string = 'default', shouldStop?: () => boolean): Promise<boolean | string> {
    let scanAfterPost = false
    let skipTrailingScan = false
    let groups: string[] = []
    const sharedPool = (task as any).__groupPool as { size: number; claim(): string | undefined; pushFront(items: string[]): void } | undefined
    const releaseUnpostedGroups = () => {
      if (!sharedPool || groups.length === 0) return
      sharedPool.pushFront(groups)
      groups = []
    }
    const scanThreeGroups = async (accountSlot: number) => {
      if (!this.scannerService?.scanQuicklyWithPage || shouldStop?.() || page.isClosed()) return
      try {
        console.log(`[Facebook] 🔍 Nick #${accountSlot} quét 3 nhóm săn khách...`)
        const found = await this.scannerService.scanQuicklyWithPage(page, 3)
        console.log(`[Facebook] 🔍 Nick #${accountSlot} quét xong 3 nhóm${typeof found === 'number' ? `, ${found} khách mới` : ''}.`)
      } catch (scanErr) {
        console.warn('[Facebook] Lỗi quét 3 nhóm:', scanErr)
      }
    }

    try {
      console.log(`[Facebook] Bắt đầu tác vụ POST_GROUP...`);
      const campaignMeta = task.campaign.metadata || {};
      const taskMeta = task.metadata || {};
      console.log('[Facebook] Debug taskMeta:', JSON.stringify(taskMeta));
      
      // Kho nhóm dùng chung khi 3 nick chạy cùng lúc. Mỗi vòng chỉ lấy 1 nhóm để nick khác không đăng trùng.
      if (sharedPool) {
          groups = []
      } else {
          groups = [...(taskMeta.remainingGroups || taskMeta.groupIds || taskMeta.schedule?.groupIds || campaignMeta.schedule?.groupIds || [])];
          if (taskMeta.remainingGroups) {
              delete taskMeta.remainingGroups;
          }
          if (!groups || groups.length === 0) {
              if (taskMeta.groupId) {
                  groups = [taskMeta.groupId];
              } else {
                  console.error('[Facebook] Không có danh sách nhóm để đăng bài trong Task này.');
                  return false;
              }
          }
      }
      if (sharedPool && sharedPool.size === 0) {
          console.log('[Facebook] Kho nhóm dùng chung đã hết.');
          return true;
      }

      const postData = campaignMeta.postData || taskMeta.postData || {};
      const rawContent = postData.content || '';
      const imageUrls = (postData.imageUrls || []).filter((url: string) => url && url.trim().length > 0);
      console.log(`[Facebook] Debug campaignMeta:`, JSON.stringify(campaignMeta));
      console.log(`[Facebook] Debug postData:`, JSON.stringify(postData));

      const settings = this.store?.getSettings();
      const maxPostsPerDay = settings?.maxPostsPerAccountPerDay ?? 8;
      const minDelaySec = Math.max(10, settings?.minPostDelaySeconds ?? 45);
      const maxDelaySec = Math.max(minDelaySec, settings?.maxPostDelaySeconds ?? 90);
      const shouldRandomizeHash = settings?.randomizeMediaHash !== false;
      // Mỗi lượt chỉ đăng ngẫu nhiên 2-5 bài rồi nhường sang nick tiếp theo để tự nhiên như người thật
      const maxPostsThisTurn = Math.floor(Math.random() * 4) + 2;
      const accountSlot = Math.max(1, Number(taskMeta.accountSlot) || 1);
      const scanFirst = accountSlot % 2 === 1;
      scanAfterPost = !scanFirst;
      console.log(`[Facebook] 🎲 Nick #${accountSlot} (${scanFirst ? 'lẻ: quét 3 nhóm rồi đăng' : 'chẵn: đăng rồi quét 3 nhóm'}) — tối đa ${maxPostsThisTurn} bài (ngẫu nhiên 2–5) rồi nghỉ nhường nick sau.`);

      if (scanFirst) {
        await scanThreeGroups(accountSlot);
      }

      // Làm ấm phiên (Pre-Warming) trên News Feed trước khi vào nhóm đăng bài
      if (!shouldStop?.() && !page.isClosed()) {
          const warmSeconds = Math.floor(Math.random() * 9) + 10; // 10-18 giây
          console.log(`[Facebook] ☕ Đang lướt News Feed làm ấm tài khoản ${warmSeconds} giây trước khi đăng bài...`);
          await this.automationService.simulateScroll(page, warmSeconds * 1000);
          if (shouldStop?.() || page.isClosed()) return false;
      }

      let postsForCurrentPage = 0;
      const MAX_POSTS_PER_PAGE = Math.floor(Math.random() * 3) + 2; // Random 2–4 bài/Page
      let publishedCount = 0;
      let skippedByCooldownCount = 0;

      while ((sharedPool ? sharedPool.size + groups.length : groups.length) > 0) {
          if (publishedCount >= maxPostsThisTurn) break
          if (shouldStop?.() || page.isClosed()) {
              console.log('[Facebook] Đã nhận lệnh dừng lịch trình Auto Post.');
              return false;
          }
          if (sharedPool && groups.length === 0) {
              const nextGroup = sharedPool.claim();
              if (!nextGroup) break;
              groups.push(nextGroup);
          }
          if (maxPostsPerDay > 0 && this.store) {
              const accStats = this.store.getAccountDailyStats(accountId);
              if (accStats.postsToday >= maxPostsPerDay) {
                  console.log(`[Facebook] 🛡️ Tài khoản ${accountId} đã chạm giới hạn ${accStats.postsToday}/${maxPostsPerDay} bài/ngày để chống ban. Kết thúc lượt của nick này.`);
                  if (!sharedPool && groups.length > 0) {
                      task.metadata = { ...(task.metadata || {}), remainingGroups: [...groups] };
                  }
                  break;
              }
          }
          if (postsForCurrentPage >= MAX_POSTS_PER_PAGE) {
              console.log(`[Facebook] Đã đăng đủ ${MAX_POSTS_PER_PAGE} bài cho Page hiện tại. Tiến hành ĐỔI PAGE KHÁC ngay trong tab này...`);
              if (this.accountPageState[accountId]) {
                  this.accountPageState[accountId].tasksDone = 999; // Ép buộc đổi Page
                  this.store?.setAccountPageState(accountId, this.accountPageState[accountId]);
              }
              // Khôi phục về trang chủ trước khi chuyển Page cho an toàn
              await page.goto('https://www.facebook.com/', { waitUntil: 'domcontentloaded' });
              await this.switchToPageContext(page, accountId);
              postsForCurrentPage = 0;
          }

          const currentIndex = 0; // Luôn lấy phần tử đầu tiên của mảng vì ta dùng splice(0, 1)

          let rawGroup = groups[currentIndex];
          
          if (!rawGroup.includes('facebook.com') && !/^\d+$/.test(rawGroup)) {
              console.log(`[Facebook] Phát hiện Từ khoá: ${rawGroup}. Đang càn quét tìm nhóm...`);
              const pageCount = this.accountPageState[accountId]?.pageCount || 1;
              const scanLimit = Math.max(10, pageCount * MAX_POSTS_PER_PAGE * 2); // Lấy dư phòng trường hợp có nhóm bật duyệt bài
              let foundUrls = await this.resolveKeywordToGroupUrls(page, rawGroup, scanLimit); 
              if (foundUrls.length > 0) {
                  console.log(`[Facebook] 🔥 Đã quét được ${foundUrls.length} nhóm cho từ khoá "${rawGroup}"! Đang nhét vào hàng đợi...`);
                  groups.splice(currentIndex, 1, ...foundUrls);
                  rawGroup = groups[currentIndex]; 
              } else {
                  console.log(`[Facebook] Không tìm thấy nhóm phù hợp (>= 10k thành viên) cho từ khoá: ${rawGroup}`);
                  groups.splice(currentIndex, 1);
                  continue;
              }
          }

          let groupUrl = rawGroup;
          if (this.store?.isGroupInCooldown(groupUrl, GROUP_POST_COOLDOWN_MS)) {
              console.log(`[Facebook] Nhóm ${groupUrl} vừa được đăng trong ${GROUP_POST_COOLDOWN_HOURS} giờ qua. Bỏ qua để tránh spam...`);
              groups.splice(currentIndex, 1);
              skippedByCooldownCount++;
              continue;
          }
          console.log(`[Facebook] [${currentIndex + 1}/${groups.length}] Đang vào nhóm để đăng bài: ${groupUrl}`);
          await page.goto(groupUrl, { waitUntil: 'domcontentloaded' });
          await this.automationService.wait(4000);

          const isCheckpoint = await page.evaluate(() => {
             const textContent = document.body?.textContent?.toLowerCase() || '';
             return window.location.href.includes('checkpoint') || 
                    textContent.includes('confirm your identity') || 
                    textContent.includes('certain actions have been restricted') ||
                    textContent.includes('xác nhận danh tính');
          });

          if (isCheckpoint) {
              console.error(`[Facebook] ❌ Tài khoản bị dính Checkpoint/Hạn chế tính năng khi vào nhóm ${groupUrl}! Dừng thực thi...`);
              if (this.store) {
                  // Gọi hàm update status về CHECKPOINT nếu có thể, hoặc throw Error để Worker bắt
                  this.store.updateAccountStatus(accountId, 'CHECKPOINT');
              }
              throw new Error('CHECKPOINT');
          }

          // Chế độ đăng chỉ tiếp tục trong nhóm mà tài khoản đã là thành viên.
          const membershipState = await page.evaluate(() => {
            const btns = Array.from(document.querySelectorAll('div[role="button"]'));
            for (const btn of btns) {
              const aria = (btn.getAttribute('aria-label') || '').toLowerCase();
              const txt = (btn.textContent || '').toLowerCase().trim();
              if (aria === 'đã tham gia' || aria === 'joined' || txt === 'đã tham gia' || txt === 'joined') return 'JOINED';
              if (aria === 'hủy yêu cầu' || aria === 'cancel request' || txt === 'hủy yêu cầu' || txt === 'cancel request') return 'PENDING';
              if (aria === 'tham gia nhóm' || aria === 'join group' || aria === 'join' || txt === 'tham gia nhóm' || txt === 'join group') return 'NOT_JOINED';
            }
            return 'UNKNOWN';
          });

          if (membershipState !== 'JOINED') {
            console.log(`[Facebook] Tài khoản chưa là thành viên (${membershipState}), bỏ qua nhóm; hãy gửi yêu cầu tham gia riêng trước.`);
            groups.splice(currentIndex, 1);
            continue;
          }
          console.log('[Facebook] Xác nhận đã là thành viên của Nhóm!');

          // Chờ trang nhóm ổn định rồi tìm đúng hộp "Bạn viết gì đi..." trên trang nhóm
          const composerTrigger = page.locator([
            'div[role="button"]:has-text("Bạn viết gì đi")',
            'div[role="button"]:has-text("Write something")',
            'div[role="button"]:has-text("What\'s on your mind")',
            'div[role="button"]:has-text("Tạo bài viết công khai")',
            'div[role="button"]:has-text("Create a public post")',
            'div[role="button"]:has-text("Bắt đầu thảo luận")',
            'div[role="button"]:has-text("Start a discussion")',
          ].join(', ')).first();

          let clickedBox = false;
          if (await composerTrigger.isVisible({ timeout: 5000 }).catch(() => false)) {
            await sleep(randomInt(500, 1200));
            clickedBox = await humanClick(composerTrigger);
          }

          if (!clickedBox) {
            const boxText = page.locator('span, div[role="button"]').filter({
              hasText: /bạn viết gì đi|write something|what'?s on your mind|tạo bài viết công khai|create a public post|bắt đầu thảo luận|start a discussion/i
            }).first();
            if (await boxText.isVisible({ timeout: 3000 }).catch(() => false)) {
              clickedBox = await humanClick(boxText);
            }
          }

          // Chờ modal Tạo bài viết thực sự mở ra (tránh fallback nhầm vào ô bình luận bên dưới feed)
          let editorLoc = page.locator('div[role="dialog"] div[role="textbox"][contenteditable="true"]').last();
          if (clickedBox) {
            const dialogOpened = await editorLoc.waitFor({ state: 'visible', timeout: 8000 }).then(() => true).catch(() => false);
            if (!dialogOpened) {
              // Thử click lại bằng simulateHumanClick nếu lần đầu chỉ scroll tới hoặc chưa bật dialog
              const fallbackSelectors = [
                'div[role="button"]:has-text("Bạn viết gì đi")',
                'div[role="button"]:has-text("Write something")',
                'div[role="button"]:has-text("Tạo bài viết công khai")',
                'div[role="button"]:has-text("Create a public post")',
              ];
              for (const sel of fallbackSelectors) {
                if (await this.automationService.simulateHumanClick(page, sel)) break;
              }
              const retried = await editorLoc.waitFor({ state: 'visible', timeout: 6000 }).then(() => true).catch(() => false);
              if (!retried) {
                clickedBox = false;
              }
            }
          }

          if (clickedBox) {
              await this.automationService.wait(1500);
              
              // Bật Đăng ẩn danh nếu được yêu cầu (chỉ tìm bên trong dialog tạo bài viết)
              if (postData.isAnonymous) {
                  console.log('[Facebook] Yêu cầu Đăng Ẩn Danh, đang tìm công tắc...');
                  let toggled = false;
                  try {
                      const anonymousSwitch = page.locator('div[role="dialog"] div[role="switch"]').first();
                      if (await anonymousSwitch.isVisible({ timeout: 2000 }).catch(() => false)) {
                          const isChecked = await anonymousSwitch.getAttribute('aria-checked');
                          if (isChecked !== 'true') {
                              await humanClick(anonymousSwitch);
                              console.log('[Facebook] Đã bật Đăng Ẩn Danh!');
                              toggled = true;
                          } else {
                              console.log('[Facebook] Đăng Ẩn Danh đã được bật sẵn.');
                          }
                      } else {
                          const textBtn = page.locator('div[role="dialog"] span, div[role="dialog"] div[role="button"]').filter({ hasText: /^Đăng ẩn danh$|^Anonymous post$/i }).first();
                          if (await textBtn.isVisible({ timeout: 1000 }).catch(() => false)) {
                              await humanClick(textBtn);
                              console.log('[Facebook] Đã click vào chữ Đăng ẩn Danh!');
                              toggled = true;
                          }
                      }
                  } catch (err) {
                      console.log('[Facebook] Lỗi khi bật Đăng ẩn danh:', (err as Error).message);
                  }

                  if (toggled) {
                      console.log('[Facebook] Đã bật Đăng Ẩn Danh!');
                      await sleep(randomInt(1800, 2900)); // Chờ popup hướng dẫn đăng ẩn danh (nếu có) xuất hiện
                      const gotItBtn = page
                        .locator('div[role="button"]')
                        .filter({ hasText: /tôi hiểu|i understand|got it/i })
                        .last();
                      if (await gotItBtn.isVisible({ timeout: 1200 }).catch(() => false)) {
                        await humanClick(gotItBtn);
                        await sleep(randomInt(700, 1300));
                      }
                  }
              }

              // Chỉ kiểm tra yêu cầu phê duyệt BÊN TRONG dialog tạo bài viết (tránh quét nhầm text trên feed nhóm)
              const requiresApproval = await page.evaluate(() => {
                 const dialogs = Array.from(document.querySelectorAll('div[role="dialog"]'));
                 const activeDialog = dialogs[dialogs.length - 1];
                 if (!activeDialog) return false;
                 const dialogText = (activeDialog.textContent || '').toLowerCase();
                 return (
                   dialogText.includes('cần quản trị viên phê duyệt') ||
                   dialogText.includes('quản trị viên sẽ xem xét') ||
                   dialogText.includes('chờ quản trị viên duyệt') ||
                   dialogText.includes('phải được quản trị viên phê duyệt') ||
                   dialogText.includes('requires admin approval') ||
                   dialogText.includes('pending admin approval') ||
                   dialogText.includes('subject to admin approval') ||
                   dialogText.includes('admin review')
                 );
              });
              
              if (requiresApproval) {
                  console.log(`[Facebook] ⚠️ Nhóm ${groupUrl} yêu cầu QUẢN TRỊ VIÊN PHÊ DUYỆT bài viết! Đưa vào Danh sách đen toàn hệ thống...`);
                  if (this.store) {
                      this.store.addToGroupBlacklist(groupUrl);
                  }
                  await page.keyboard.press('Escape');
                  groups.splice(currentIndex, 1);
                  continue;
              }
          }

          if (!clickedBox) {
              console.error('[Facebook] Không mở được hộp tạo bài viết trong nhóm. Có thể nhóm chưa duyệt thành viên hoặc bị khóa đăng. Bỏ qua nhóm này...');
              groups.splice(currentIndex, 1);
              continue;
          }

          if (shouldStop?.() || page.isClosed()) return false;

          console.log('[Facebook] Đang nhập nội dung vào Editor trong hộp thoại...');
          editorLoc = page.locator('div[role="dialog"] div[role="textbox"][contenteditable="true"]').last();

          if (await editorLoc.isVisible().catch(() => false)) {
              console.log('[Facebook] Bắt đầu nhập nội dung bài đăng tự nhiên như người thật...');
              const postText = resolveSpintax(rawContent) || ' ';
              await humanInsertPostText(page, editorLoc, postText);

              // Đảm bảo Lexical editor của Facebook thực sự nhận nội dung
              const currentEditorText = (await editorLoc.textContent().catch(() => '') || '').trim();
              if (postText.trim() && currentEditorText.length === 0) {
                console.log('[Facebook] Editor chưa nhận text, thử gõ bàn phím tự nhiên trực tiếp...');
                if (await humanClick(editorLoc)) {
                  await sleep(randomInt(350, 700));
                  await humanType(page, postText);
                  await sleep(randomInt(900, 1600));
                }
              }
          } else {
              console.error('[Facebook] Không tìm thấy vùng nhập văn bản (Editor) trong hộp thoại. Bỏ qua nhóm này...');
              groups.splice(currentIndex, 1);
              continue;
          }

          if (shouldStop?.() || page.isClosed()) return false;

          if (imageUrls && imageUrls.length > 0) {
              console.log(`[Facebook] Đang đính kèm ${imageUrls.length} ảnh${shouldRandomizeHash ? ' (Anti-Hash)' : ''}...`);
              const preparedMedia = imageUrls.map((p: string) =>
                  shouldRandomizeHash ? createUniqueHashMediaCopy(p) : { targetPath: p, cleanup: () => {} }
              );
              const uploadPaths = preparedMedia.map((m: { targetPath: string }) => m.targetPath);

              try {
                  const addPhotoBtn = page.locator('div[role="dialog"] div[aria-label*="Ảnh/video"], div[role="dialog"] div[aria-label*="Photo/video"], div[role="dialog"] div[aria-label*="Thêm ảnh/video"]').locator('visible=true').first();
                  
                  if (await addPhotoBtn.isVisible().catch(() => false)) {
                      console.log('[Facebook] Đã tìm thấy nút Thêm Ảnh/Video, di chuột tự nhiên bấm...');
                      const [fileChooser] = await Promise.all([
                        page.waitForEvent('filechooser', { timeout: 10000 }).catch(() => null),
                        humanClick(addPhotoBtn)
                      ]);
                      
                      if (fileChooser) {
                          await fileChooser.setFiles(uploadPaths);
                          console.log('[Facebook] Upload ảnh thành công thông qua FileChooser.');
                      }
                  } else {
                      console.log('[Facebook] Không tìm thấy nút Thêm Ảnh/Video trên UI, thử tìm trực tiếp thẻ input file trong hộp thoại...');
                      const fileInput = page.locator('div[role="dialog"] input[type="file"]').last();
                      if (await fileInput.count() > 0) {
                          await fileInput.setInputFiles(uploadPaths);
                          console.log('[Facebook] Upload ảnh thành công trực tiếp qua thẻ input.');
                      }
                  }
                  await this.automationService.wait(3000);
              } finally {
                  for (const m of preparedMedia) {
                      m.cleanup();
                  }
              }
          }

          console.log('[Facebook] Đang chờ nút Đăng (Post) sẵn sàng và bấm...');
          
          const findEnabledPostButton = async () => {
              const strictSelectors = [
                  'div[role="dialog"] div[aria-label="Đăng"][role="button"]',
                  'div[role="dialog"] div[aria-label="Post"][role="button"]',
                  'div[role="dialog"] div[aria-label="Đăng bài"][role="button"]',
                  'div[role="dialog"] div[aria-label="Publish"][role="button"]',
              ];
              for (const sel of strictSelectors) {
                  const btn = page.locator(sel).last();
                  if (await btn.isVisible().catch(() => false)) {
                      const disabled = await btn.getAttribute('aria-disabled').catch(() => null);
                      if (disabled !== 'true') return { btn, sel };
                  }
              }
              const exactTextBtn = page.locator('div[role="dialog"] div[role="button"]').filter({
                  hasText: /^(Đăng|Post|Đăng bài|Publish)$/i
              }).last();
              if (await exactTextBtn.isVisible().catch(() => false)) {
                  const disabled = await exactTextBtn.getAttribute('aria-disabled').catch(() => null);
                  if (disabled !== 'true') return { btn: exactTextBtn, sel: 'exactTextBtn' };
              }
              return null;
          };

          // Chờ tối đa 25 giây để ảnh/video upload xong và nút Đăng sáng lên
          let posted = false;
          for (let waitAttempt = 0; waitAttempt < 25; waitAttempt++) {
              if (shouldStop?.() || page.isClosed()) return false;
              const found = await findEnabledPostButton();
              if (found) {
                  await sleep(randomInt(750, 1600));
                  await humanClick(found.btn);
                  console.log(`[Facebook] Đã bấm nút Đăng tự nhiên qua selector: ${found.sel}`);
                  posted = true;
                  break;
              }
              await this.automationService.wait(1000);
          }

          if (posted) {
              console.log('[Facebook] Đã bấm Đăng. Đang đợi Facebook hoàn tất gửi bài (hộp thoại đóng lại)...');
              let closed = await editorLoc.waitFor({ state: 'hidden', timeout: 8000 }).then(() => true).catch(() => false);
              if (!closed && !shouldStop?.() && !page.isClosed()) {
                  // Nếu hộp thoại vẫn chưa đóng, thử bấm lại nếu nút Đăng vẫn còn sẵn sàng
                  const retryFound = await findEnabledPostButton();
                  if (retryFound) {
                      console.log('[Facebook] Hộp thoại chưa đóng, thử bấm lại nút Đăng...');
                      await humanClick(retryFound.btn).catch(() => {});
                  }
                  closed = await editorLoc.waitFor({ state: 'hidden', timeout: 15000 }).then(() => true).catch(() => false);
              }
              await this.automationService.wait(4000);

              // Kiểm tra thông báo cấm đăng/hạn chế (chỉ kiểm tra trong dialog/cảnh báo ngắn, tránh dính chữ trong bài viết feed)
              const isRestricted = await page.evaluate(() => {
                  const containers = Array.from(document.querySelectorAll('div[role="dialog"], div[role="alert"]'));
                  const targetEls = containers.length > 0
                    ? containers.flatMap(c => Array.from(c.querySelectorAll('span, div, h2')))
                    : Array.from(document.querySelectorAll('span, h2'));
                  return targetEls.some(el => {
                    const t = (el.textContent || '').toLowerCase().trim();
                    if (!t || t.length > 260) return false;
                    return (
                      t.includes('bạn bị hạn chế') ||
                      t.includes('hiện tại đang cấm đăng') ||
                      t.includes('tạm thời bị chặn') ||
                      t.includes("can't post right now") ||
                      t.includes('hành động của bạn bị hạn chế') ||
                      t.includes('you are restricted') ||
                      t.includes("you're restricted")
                    );
                  });
              });

              if (isRestricted) {
                  console.error('[Facebook] 🚨 Phát hiện thông báo cấm đăng/hạn chế từ Facebook để tránh spam!');
                  skipTrailingScan = true;
                  return 'RESTRICTED';
              }

              postsForCurrentPage++;
              publishedCount++;
              this.store?.recordGroupPost(groupUrl, GROUP_POST_COOLDOWN_MS);
              this.store?.incrementAccountDailyPost(accountId, 1);
              groups.splice(currentIndex, 1); // Xóa khỏi danh sách sau khi đăng thành công

              // Đủ 2–5 bài của lượt này mà còn nhóm -> nhường nick kế tiếp (quét 3 nhóm nằm ở đầu hoặc cuối lượt, theo số lẻ/chẵn)
              if (publishedCount >= maxPostsThisTurn && (groups.length > 0 || (sharedPool && sharedPool.size > 0))) {
                  const left = groups.length + (sharedPool?.size || 0);
                  console.log(`[Facebook] 🔄 Đã đăng xong ${publishedCount}/${maxPostsThisTurn} bài cho lượt này. Còn khoảng ${left} nhóm cho nick khác.`);
                  if (!sharedPool && groups.length > 0) {
                      task.metadata = { ...(task.metadata || {}), remainingGroups: [...groups] };
                  }
                  break;
              }

              if (groups.length > 0) {
                 const randomDelay = (Math.floor(Math.random() * (maxDelaySec - minDelaySec + 1)) + minDelaySec) * 1000;
                 console.log(`[Facebook] Đã đăng ${publishedCount}/${maxPostsThisTurn} bài lượt này (${postsForCurrentPage}/${MAX_POSTS_PER_PAGE} bài của Page). Nghỉ ngơi ${Math.round(randomDelay/1000)} giây trước khi tiếp tục...`);
                 const steps = Math.ceil(randomDelay / 1000);
                 for (let s = 0; s < steps; s++) {
                   if (shouldStop?.() || page.isClosed()) return false;
                   await this.automationService.wait(1000);
                 }
              }
          } else {
              console.error('[Facebook] Nút Đăng không sáng hoặc không tìm thấy. Bỏ qua nhóm này...');
              groups.splice(currentIndex, 1);
              continue;
          }
      }

      if (publishedCount === 0 && skippedByCooldownCount > 0) {
          console.log('[Facebook] Tất cả nhóm đang trong thời gian nghỉ. Không có bài nào được đăng.');
          return 'ALREADY_DONE';
      }

      return true;

    } catch (e) {
       skipTrailingScan = true;
       if (shouldStop?.()) {
           console.log('[Facebook] Đã dừng tác vụ postToGroup theo yêu cầu.');
           return false;
       }
       console.error('[Facebook] Lỗi trong quá trình postToGroup:', e);
       return false;
    } finally {
       releaseUnpostedGroups();
       if (scanAfterPost && !skipTrailingScan && !shouldStop?.() && !page.isClosed()) {
         const accountSlot = Math.max(1, Number((task?.metadata || {}).accountSlot) || 1);
         await scanThreeGroups(accountSlot);
       }
    }
  }

  private async joinGroupsFromList(page: Page, task: any, accountId: string, shouldStop?: () => boolean): Promise<boolean> {
    const meta = task.metadata || task.campaign?.metadata || {}
    const groups: string[] = meta.groupIds || meta.schedule?.groupIds || []
    if (!groups.length) return false
    let allSucceeded = true
    for (const group of groups) {
      if (shouldStop?.() || page.isClosed()) break
      const url = /^https?:\/\//i.test(group) ? group : `https://www.facebook.com/groups/${group}`
      if (!/^https:\/\/(?:www\.)?facebook\.com\/groups\//i.test(url)) {
        console.warn(`[Facebook] Bỏ qua URL nhóm không hợp lệ: ${group}`)
        allSucceeded = false
        continue
      }
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 35000 })
      await sleep(randomInt(2200, 3800))
      const vp = page.viewportSize() ?? { width: 1280, height: 800 }
      await humanMoveTo(page, randomInt(240, Math.round(vp.width * 0.65)), randomInt(160, 420)).catch(() => {})
      await page.mouse.wheel(0, randomInt(140, 320)).catch(() => {})
      await sleep(randomInt(1100, 2200))

      const membershipState = await page.evaluate(() => {
        const buttons = Array.from(document.querySelectorAll('[role="button"], button')) as HTMLElement[]
        const labels = buttons.map((button) => `${button.getAttribute('aria-label') || ''} ${button.innerText || ''}`.toLowerCase().trim())
        if (labels.some((label) => /đã tham gia|joined/.test(label))) return 'joined'
        if (labels.some((label) => /hủy yêu cầu|cancel request|đã gửi yêu cầu/.test(label))) return 'pending'
        return 'not_joined'
      }).catch(() => 'unknown')

      let state: string = membershipState
      if (membershipState === 'not_joined') {
        const joinBtn = page
          .locator('[role="button"], button')
          .filter({ hasText: /^\s*(?:Tham gia nhóm|Join group)\s*$/i })
          .first()
        const clicked = await humanClick(joinBtn)
        state = clicked ? 'requested' : 'unknown'
      }
      if (state === 'unknown') allSucceeded = false
      console.log(`[Facebook] Yêu cầu tham gia nhóm ${url}: ${state} (account ${accountId})`)
      if (state === 'requested') {
        await sleep(randomInt(2200, 3600))
        const dialog = page.locator('[role="dialog"]:visible').last()
        if (await dialog.count().catch(() => 0)) {
          const questionFields = dialog.locator('textarea:visible, input[type="text"]:visible, [contenteditable="true"]:visible')
          const fieldCount = await questionFields.count().catch(() => 0)
          let answered = true
          for (let index = 0; index < fieldCount; index += 1) {
            const field = questionFields.nth(index)
            const question = await field.evaluate((el) => {
              const parent = el.parentElement?.parentElement
              return `${parent?.innerText || ''} ${el.getAttribute('aria-label') || el.getAttribute('placeholder') || ''}`.trim()
            }).catch(() => '')
            const answer = await this.groupJoinAnswerer?.(question)
            if (!answer) { answered = false; break }
            if (await humanClick(field)) {
              await sleep(randomInt(350, 720))
              await humanType(page, answer)
              await sleep(randomInt(500, 1050))
            }
          }
          if (answered) {
            const submit = dialog.getByRole('button', { name: /gửi|submit|send|tham gia nhóm|join group/i }).last()
            if (await submit.isVisible().catch(() => false)) {
              await sleep(randomInt(500, 1100))
              await humanClick(submit).catch(() => {})
            } else {
              allSucceeded = false
            }
          } else {
            console.warn(`[Facebook] Không tạo được câu trả lời cho biểu mẫu tham gia ${url}`)
            allSucceeded = false
          }
        }
      }
      await sleep(randomInt(1800, 3600))
    }
    return allSucceeded
  }
}
