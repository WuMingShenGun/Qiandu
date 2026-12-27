import type { CdpBrowser } from './cdp-browser.ts';
import { cognitivePdf } from '../../apps/server/test/p1-model.ts';
import { expandProvider, openProviderForm } from './model-settings-smoke.ts';
const json = JSON.stringify;
const helpers = `
const one = selector => document.querySelector(selector);
const all = selector => [...document.querySelectorAll(selector)];
const has = text => document.body.innerText.includes(text);
const button = (text,scope=document) => [...scope.querySelectorAll('button:not(:disabled),a')].find(el=>el.innerText.includes(text));
const section = text => all('h2,h3').find(el=>el.innerText.includes(text))?.closest('section');
const label = (text,scope=document) => [...scope.querySelectorAll('label')].find(el=>el.textContent.includes(text))?.querySelector('input,select,textarea');
function fill(el,value){
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el),'value').set.call(el,value);
  for(const name of ['input','change']) el.dispatchEvent(new Event(name,{bubbles:true}));
}
const modelRow = all('[aria-label="Loopback 的模型"] li').find(el=>el.innerText.includes('e2e-chat-model'));
const acpRow = one('[aria-label="管理模型 Mock Agy ACP"]')?.closest('li');
const api = async path => {
  const response=await fetch('/v1/'+path);
  if(!response.ok) throw Error('GET '+path+' '+response.status);
  return response.json();
};`;
export function cognitiveBrowser(browser: CdpBrowser) {
  const evaluate = <Result = void>(code: string) =>
    browser.evaluate<Result>(`(async()=>{${helpers}\n${code}})()`);
  const wait = (condition: string) =>
    browser.waitFor(
      condition,
      `(async()=>{${helpers}\nreturn ${condition}})()`,
      10000,
      50,
    );
  const text = (content: string) => wait(`has(${json(content)})`);
  const go = (hash: string) => evaluate(`location.hash=${json(hash)}`);
  async function click(target: string) {
    await wait(`!!(${target})`);
    await evaluate(`(${target}).click()`);
  }
  const press = (name: string, scope = 'document') =>
    click(`button(${json(name)},${scope})`);
  const select = (selector: string) => click(`one(${json(selector)})`);
  async function fill(selector: string, value: string) {
    await wait(`!!one(${json(selector)}) && !one(${json(selector)}).disabled`);
    await evaluate(`fill(one(${json(selector)}),${json(value)})`);
  }
  const answer = (name: string, value: string) =>
    fill(`[aria-label="${name}"]`, value);
  const closeSidebar = () => select('[aria-label="关闭阅读侧栏"]');
  async function configureModel(baseUrl: string, key: string) {
    await openProviderForm(browser, 'HTTP');
    await evaluate(`const form=section('新增 HTTP 模型接入点');
    fill(label('显示名称',form),'Loopback');fill(label('Base URL',form),${json(baseUrl)});fill(label('API Key',form),${json(key)})`);
    await press('保存接入点');
    await expandProvider(browser, 'Loopback');
    await press('+ 添加模型', `one('[aria-label="Loopback 的模型"]')`);
    await wait(`!!one('[aria-label="添加模型 Loopback"]')`);
    await evaluate(`const form=one('[aria-label="添加模型 Loopback"]');
    fill(label('Model ID',form),'e2e-chat-model'); label('image',form).click()`);
    await press('添加模型', `one('[aria-label="添加模型 Loopback"]')`);
    await press('确认参数', 'modelRow');
    await press('确认并启用', 'modelRow');
    await wait(
      `modelRow.innerText.includes('manual') && modelRow.innerText.includes('已启用')`,
    );
    const catalogId = await evaluate<string>(
      `return (await api('models')).models[0].id`,
    );
    for (const [tier, name] of Object.entries({
      fast: '快速',
      standard: '标准',
      deep: '深度',
      vision: '视觉',
    })) {
      const selector = `[aria-label="${name}默认模型"]`;
      const optionValue = 'model:' + catalogId;
      await wait(
        `!!one('${selector}') && !one('${selector}').matches(':disabled')`,
      );
      await evaluate(`one('${selector}').click()`);
      await wait(`!!one('[role="option"][data-value=${json(optionValue)}]')`);
      await evaluate(
        `one('[role="option"][data-value=${json(optionValue)}]').click()`,
      );
      await wait(
        `(await api('models/routing-defaults')).slots.find(slot=>slot.tier==='${tier}').catalogModelId===${json(catalogId)}`,
      );
    }
    return catalogId;
  }
  async function importBook() {
    await go('#/import');
    await text('选择或拖入 PDF / EPUB 书籍');
    await evaluate(`const input=one('input[type=file]');const transfer=new DataTransfer();
    transfer.items.add(new File([new Uint8Array(${json([...cognitivePdf()])})],'Memory.pdf',{type:'application/pdf'}));
    input.files=transfer.files;input.dispatchEvent(new Event('change',{bubbles:true}))`);
    await text('Memory.pdf');
    await press('下一步：选择模式');
    await press('认知理解');
    await press('下一步：原文外发授权');
    await select('input[name=outboundAuth]');
    await press('上传并开始解析');
    await text('完成导入');
    await fill('textarea', '记住并运用提取练习');
    await press('完成导入');
    await press('查看书籍详情');
  }
  return {
    evaluate,
    wait,
    text,
    go,
    click,
    press,
    select,
    fill,
    answer,
    closeSidebar,
    configureModel,
    importBook,
  };
}
