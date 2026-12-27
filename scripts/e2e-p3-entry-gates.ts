import assert from 'node:assert/strict';
import { CdpBrowser } from './lib/cdp-browser.ts';
import { withSmokeServer } from './lib/p1-smoke.ts';
import { createManualClock } from '../packages/shared/src/clock.ts';

const stubSource = [
  "const scenario=new URL(location.href).searchParams.get('gate')||'ready';",
  "const json=(value,status=200)=>new Response(JSON.stringify(value),{status,headers:{'content-type':'application/json'}});",
  'const originalFetch=window.fetch.bind(window);',
  "const book={id:'book-a',fileHash:'synthetic',title:'Synthetic Book',originalFilename:'Synthetic Book.pdf',fileSizeBytes:1,originalPdfPath:'',readingMode:scenario.startsWith('reflective')?'reflective':'cognitive',subGenre:'undecided',allowOutboundContent:scenario!=='unauthorized',readingGoal:null,pageCount:1,importStatus:'readable',deletedAt:null,purgeAfter:null,createdAt:'2026-01-01T00:00:00.000Z',updatedAt:'2026-01-01T00:00:00.000Z'};",
  "const structureState=['reflective-prepared','reflective-partial','shared','large'].includes(scenario)?'available':'missing';",
  "const graph={bookId:'book-a',mode:book.readingMode,targetRetention:0.8,redThreshold:0.6,chapters:[{chapterId:'chapter-a',chapterIndex:0,title:'Synthetic Chapter',level:1,sectionKind:'content',structureState,read:false}],clusters:[],objects:[],edges:[]};",
  `if(scenario==='reflective-partial') graph.chapters.push(
    {...graph.chapters[0], chapterId:'missing',chapterIndex:1,title:'第二章',structureState:'missing'},
    {...graph.chapters[0], chapterId:'ocr',chapterIndex:2,title:'第三章',structureState:'needs_ocr'});`,
  `if(scenario==='large'){
    graph.objects=Array.from({length:800},(_,i)=>({id:'p'+i,statement:'知识点 '+i,chapterId:'chapter-a',anchors:[],reviewHistory:[]}));
    graph.edges=Array.from({length:799},(_,i)=>({id:'e'+i,sourceId:'p'+i,targetId:'p'+(i+1),layer:'l2'}));
    graph.clusters=[{id:'large',chapterId:'chapter-a',clusterSeq:0,claim:'合成论点',childObjectIds:graph.objects.map(node=>node.id),coverage:0,hasRed:false,hasYellow:false,stale:false,anchors:[],childSnapshots:[]}];
  }`,
  `if(scenario==='shared'){
    graph.chapters=[
      {chapterId:'chapter-a',chapterIndex:0,title:'共享对象章节',level:1,sectionKind:'content',structureState:'available',read:true},
      {chapterId:'chapter-b',chapterIndex:1,title:'未备课占位章节',level:1,sectionKind:'content',structureState:'missing',read:false},
      {chapterId:'chapter-c',chapterIndex:2,title:'末尾章节',level:1,sectionKind:'content',structureState:'available',read:false},
    ];
    graph.clusters=[
      {id:'c1',chapterId:'chapter-a',clusterSeq:0,claim:'共享论点一',childObjectIds:['shared','o2'],childSnapshots:[],coverage:0.5,hasRed:false,hasYellow:true,stale:false,anchors:[],unitIds:[]},
      {id:'c2',chapterId:'chapter-a',clusterSeq:1,claim:'共享论点二',childObjectIds:['shared'],childSnapshots:[],coverage:0,hasRed:false,hasYellow:false,stale:false,anchors:[],unitIds:[]},
      {id:'c3',chapterId:'chapter-c',clusterSeq:0,claim:'末尾论点',childObjectIds:['o3'],childSnapshots:[],coverage:0,hasRed:false,hasYellow:false,stale:false,anchors:[],unitIds:[]},
    ];
    graph.objects=[
      {id:'shared',bookId:'book-a',chapterId:'chapter-a',statement:'长期记忆的形成依赖间隔复习与主动提取相结合的练习方式与及时反馈',objectType:'concept',anchors:[],status:'judged',importance:5,isOrphaned:false,stateVersion:1,createdAt:'2026-01-01T00:00:00.000Z',updatedAt:'2026-01-01T00:00:00.000Z',masteryScore:null,masteryColor:'gray',retrievability:null,lastVerdict:'partial',dueAt:null,waitingForAdmission:true,reviewHistory:[]},
      {id:'o2',bookId:'book-a',chapterId:'chapter-a',statement:'第二个知识点',objectType:'concept',anchors:[],status:'candidate',importance:3,isOrphaned:false,stateVersion:1,createdAt:'2026-01-01T00:00:00.000Z',updatedAt:'2026-01-01T00:00:00.000Z',masteryScore:null,masteryColor:'gray',retrievability:null,lastVerdict:null,dueAt:null,waitingForAdmission:false,reviewHistory:[]},
      {id:'o3',bookId:'book-a',chapterId:'chapter-c',statement:'末尾知识点',objectType:'concept',anchors:[],status:'candidate',importance:3,isOrphaned:false,stateVersion:1,createdAt:'2026-01-01T00:00:00.000Z',updatedAt:'2026-01-01T00:00:00.000Z',masteryScore:null,masteryColor:'gray',retrievability:null,lastVerdict:null,dueAt:null,waitingForAdmission:false,reviewHistory:[]},
    ];
  }`,
  'window.graphRequests=0;',
  'window.fetch=async(input,init)=>{',
  "const url=new URL(typeof input==='string'?input:input.url,location.href);",
  "if(!url.pathname.startsWith('/v1/'))return originalFetch(input,init);",
  "const path=url.pathname;const available=scenario!=='no-ai';",
  "if(path==='/v1/health')return json({status:'ok',service:'qiandu',version:'test',schemaVersion:12,timestamp:new Date().toISOString(),authMode:'none'});",
  "if(path==='/v1/auth/status')return json({authMode:'none',initialized:true,authenticated:true});",
  "if(path==='/v1/capabilities')return json({generatedAt:new Date().toISOString(),authMode:'none',aiEnabled:available,features:{ocr:{available,reason:null},prep:{available,reason:available?null:'provider_not_configured'},checkpoint:{available,reason:null},annotateClassify:{available,reason:null},review:{available,reason:available?null:'provider_not_configured'},freeChat:{available,reason:null,sub:{webSearch:{available:false,reason:null},noteSearch:{available:false,reason:null},semanticSearch:{available:false,reason:null},pageControl:{available:false,reason:null}}}},models:[],limits:{dailyNew:15,dailyTotal:30,perBookRatio:0.75,prepMaxParallel:3}});",
  "if(path==='/v1/books/book-a')return json({book,chapters:[],latestJob:null});",
  "if(path==='/v1/books/book-a/graph'){window.graphRequests++;if(scenario==='retry' && window.graphRequests===1)return json({},503);return json(graph);}",
  "if(path==='/v1/books/book-a/prep')return json({bookId:'book-a',prepStatus:'idle',prepDenominatorLocked:false,activeL2Denominator:0,sourceLanguage:'unknown',qaLanguage:'zh-CN',latestPrepJob:null,chapters:graph.chapters.map(chapter=>({...chapter,chapterPrepState:{status:'pending',totalClusters:0,usableClusters:0,errorCode:null},unitCount:0,objectCount:0}))});",
  "if(path==='/v1/review/summary')return json({localDay:'2026-12-16',dueCount:0,newCount:0,groupCount:0,backlogCount:0,waitingCount:0,unauthorizedCount:0,remainingNew:15,remainingTotal:30,freezeState:{vacationPausedAt:null,backlogSoftLandingUntilDay:null,isSoftLandingActive:false,effectiveDailyNew:15,configuredDailyNew:15}});",
  "if(path==='/v1/review/upcoming')return json({localDay:'2026-12-16',total:0,counts:{tomorrow:0,next_7_days:0,later:0},items:[]});",
  "if(path==='/v1/review/sessions/active')return json({session:null});",
  "if(path==='/v1/settings/cognitive')return json({allowAnswerPaste:false});",
  "return json({error:{code:'NOT_FOUND',message:'Synthetic route not stubbed'}},404);};",
].join('\n');

await withSmokeServer(
  'dialogue',
  async (_server, origin, resources) => {
    const browser = await CdpBrowser.launch({ width: 1280, height: 800 });
    resources.defer(() => browser.close());
    await browser.onNewDocument(stubSource);
    await browser.navigate(origin + '/');
    const pressArrow = async (key: 'ArrowLeft' | 'ArrowRight') => {
      const windowsVirtualKeyCode = key === 'ArrowLeft' ? 37 : 39;
      for (const type of ['keyDown', 'keyUp'] as const) {
        await browser.send('Input.dispatchKeyEvent', {
          type,
          key,
          code: key,
          windowsVirtualKeyCode,
          nativeVirtualKeyCode: windowsVirtualKeyCode,
        });
      }
    };
    for (const [width, height] of [
      [1280, 800],
      [720, 900],
    ] as const) {
      await browser.setViewport(width, height);
      async function openCanvas() {
        if (width === 720) {
          await browser.waitFor(
            'mobile graph outline',
            "!!document.querySelector('[data-graph-outline]')",
          );
          await browser.evaluate(
            "document.querySelector('[data-graph-mode-toggle]').click()",
          );
        }
        await browser.waitFor(
          'canvas ready',
          "!!document.querySelector('.graph-canvas')",
        );
      }
      await browser.navigate(origin + '/?gate=retry#/books/book-a/graph');
      await browser.waitFor(
        'retry and return after failure',
        "document.body.innerText.includes('返回书籍详情') && document.querySelector('.graph-page button')",
      );
      await browser.evaluate(
        "document.querySelector('.graph-page button').click()",
      );
      await openCanvas();
      await browser.waitFor(
        'successful graph retry',
        "window.graphRequests===2 && document.querySelector('.graph-canvas')",
      );
      await browser.navigate(origin + '/?gate=large#/books/book-a/graph');
      await openCanvas();
      await browser.waitFor(
        'large graph',
        "document.querySelector('[data-graph-node=large]')",
      );
      await browser.evaluate(
        "document.querySelector('[data-graph-node=large]').click()",
      );
      await browser.waitFor(
        'cluster details',
        "document.querySelector('.graph-details .graph-action')",
      );
      await browser.evaluate(
        "document.querySelector('.graph-details .graph-action').click()",
      );
      await browser.waitFor(
        'first object',
        'Boolean(document.querySelector(\'[data-graph-kind="object"]\'))',
      );
      const benchmark = await browser.evaluate<{
        visible: number;
        hasFinal: boolean;
        transform: string;
        point: { x: number; y: number };
      }>(`(()=>{
      const canvas=document.querySelector('[aria-label="知识图谱画布"]');
      const rect=canvas.getBoundingClientRect();
      let point=null;
      for(let y=rect.top+30;y<rect.bottom-90&&!point;y+=16){
        for(let x=rect.left+30;x<rect.right-30;x+=16){
          const el=document.elementFromPoint(x,y);
          if(el && !el.closest('[data-graph-node],[data-graph-toggle],.graph-canvas-controls')){ point={x,y}; break; }
        }
      }
      if(!point) throw Error('No empty canvas point for panning');
      return {
        visible:canvas.querySelectorAll('[data-graph-node]').length,
        hasFinal:Boolean(canvas.querySelector('[data-graph-node=p799]')),
        transform:canvas.querySelector('.graph-surface').style.transform,
        point,
      };
    })()`);
      assert(benchmark.visible > 0 && benchmark.visible < 40);
      assert.equal(benchmark.hasFinal, false);
      await browser.send('Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        x: benchmark.point.x,
        y: benchmark.point.y,
      });
      await browser.send('Input.dispatchMouseEvent', {
        type: 'mousePressed',
        x: benchmark.point.x,
        y: benchmark.point.y,
        button: 'left',
        buttons: 1,
        clickCount: 1,
      });
      await browser.send('Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        x: benchmark.point.x,
        y: benchmark.point.y - 160,
        button: 'left',
        buttons: 1,
      });
      await browser.send('Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        x: benchmark.point.x,
        y: benchmark.point.y - 160,
        button: 'left',
        buttons: 0,
        clickCount: 1,
      });
      await browser.waitFor(
        'large graph panned with viewport clipping',
        `document.querySelector('.graph-surface').style.transform !== ${JSON.stringify(benchmark.transform)}`,
      );
      const afterPan = await browser.evaluate<{ visible: number }>(
        `(()=>{const canvas=document.querySelector('[aria-label="知识图谱画布"]'); return {visible: canvas.querySelectorAll('[data-graph-node]').length};})()`,
      );
      assert(afterPan.visible > 0 && afterPan.visible < 40);
      console.info(
        '[P3 graph benchmark]',
        width + 'x' + height,
        '800 nodes, 799 edges, viewport clipping',
        { before: benchmark.visible, after: afterPan.visible },
      );
      await browser.navigate(origin + '/?gate=shared#/books/book-a/graph');
      await openCanvas();
      await browser.waitFor(
        'shared graph clusters',
        `Boolean(document.querySelector('[data-graph-toggle="cluster:c1"]'))`,
      );
      assert.deepEqual(
        await browser.evaluate<{ tag: string; role: string | null }>(
          `(()=>{const el=document.querySelector('[data-graph-node="chapter-b"]');return {tag:el.tagName,role:el.getAttribute('role')};})()`,
        ),
        { tag: 'DIV', role: 'note' },
      );
      await browser.evaluate(
        `document.querySelector('[data-graph-toggle="cluster:c1"]').click()`,
      );
      await browser.waitFor(
        'shared object card',
        `Boolean(document.querySelector('[data-graph-node="shared"]'))`,
      );
      const sharedCard = await browser.evaluate<{
        lines: number;
        badge: string;
        quality: string | null;
        inner: {
          top: number;
          bottom: number;
          left: number;
          right: number;
        };
        children: Array<{
          name: string;
          top: number;
          bottom: number;
          left: number;
          right: number;
        }>;
      }>(`(()=>{
        const card=document.querySelector('[data-graph-node="shared"]');
        const cardRect=card.getBoundingClientRect();
        const style=getComputedStyle(card);
        const scale=cardRect.width/card.offsetWidth;
        const inner={
          top:cardRect.top+parseFloat(style.borderTopWidth)*scale,
          bottom:cardRect.bottom-parseFloat(style.borderBottomWidth)*scale,
          left:cardRect.left+parseFloat(style.borderLeftWidth)*scale,
          right:cardRect.right-parseFloat(style.borderRightWidth)*scale,
        };
        const rect=el=>{const r=el.getBoundingClientRect();return {top:r.top,bottom:r.bottom,left:r.left,right:r.right};};
        const strong=card.querySelector('strong');
        const small=card.querySelector('small');
        const badge=card.querySelector('.graph-shared-badge');
        const quality=card.querySelector('.graph-quality');
        const lineHeight=parseFloat(getComputedStyle(strong).lineHeight);
        return {
          lines:strong.getBoundingClientRect().height/scale/lineHeight,
          badge:badge.textContent,
          quality:quality?quality.textContent:null,
          inner,
          children:[
            {name:'strong',...rect(strong)},
            {name:'small',...rect(small)},
            {name:'shared badge',...rect(badge)},
            ...(quality?[{name:'quality badge',...rect(quality)}]:[]),
          ],
        };
      })()`);
      assert(
        sharedCard.lines >= 2.9,
        `expected shared statement to wrap without 2-line truncation, got ${sharedCard.lines} lines`,
      );
      assert.equal(sharedCard.badge, '共属 2 论点');
      assert.equal(sharedCard.quality, '部分掌握');
      for (const child of sharedCard.children) {
        assert(
          child.top >= sharedCard.inner.top &&
            child.bottom <= sharedCard.inner.bottom &&
            child.left >= sharedCard.inner.left &&
            child.right <= sharedCard.inner.right,
          `${child.name} was clipped by the shared object card: ${JSON.stringify(child)} outside ${JSON.stringify(sharedCard.inner)}`,
        );
      }
      await browser.evaluate(
        `document.querySelector('[data-graph-node="c2"]').focus()`,
      );
      assert.equal(
        await browser.evaluate<string>(
          `document.activeElement?.getAttribute('data-graph-view-id')`,
        ),
        'cluster:c2',
      );
      await pressArrow('ArrowRight');
      await browser.waitFor(
        'arrow navigation skips unprepared chapter placeholder',
        `document.activeElement?.getAttribute('data-graph-view-id') === 'chapter:chapter-c'`,
      );
      await pressArrow('ArrowLeft');
      await browser.waitFor(
        'arrow navigation skips back over unprepared chapter placeholder',
        `document.activeElement?.getAttribute('data-graph-view-id') === 'cluster:c2'`,
      );
      await browser.evaluate(
        `document.querySelector('[data-graph-node="chapter-a"]').focus()`,
      );
      await pressArrow('ArrowLeft');
      await browser.evaluate(
        `new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))`,
      );
      assert.equal(
        await browser.evaluate<string>(
          `document.activeElement?.getAttribute('data-graph-view-id')`,
        ),
        'chapter:chapter-a',
      );
      console.info(
        '[P3 graph card]',
        width + 'x' + height,
        'shared two-line card fits and keyboard focus skips placeholders',
      );
      await browser.navigate(origin + '/?gate=ready#/');
      await browser.waitFor(
        'review link with available capability',
        'Boolean(document.querySelector(\'a[href="#/review"]\'))',
      );
      await browser.evaluate('document.activeElement.blur()');
      for (let step = 0; step < 12; step += 1) {
        if (
          await browser.evaluate(
            'document.activeElement.getAttribute("href") === "#/review"',
          )
        )
          break;
        await browser.pressKey('Tab');
      }
      await browser.evaluate(
        'document.querySelector(\'a[href="#/review"]\').focus()',
      );
      assert.equal(
        await browser.evaluate('document.activeElement.getAttribute("href")'),
        '#/review',
      );
      assert.equal(
        await browser.evaluate(
          "getComputedStyle(document.activeElement).outlineStyle !== 'none'",
        ),
        true,
      );
      await browser.pressKey('Enter');
      await browser.waitFor(
        'review route empty state',
        "document.body.innerText.includes('今天没有到期的复习')",
      );

      await browser.navigate(origin + '/?gate=graph#/books/book-a');
      await browser.waitFor(
        'authorized cognitive graph entry',
        "[...document.querySelectorAll('a')].some(link=>link.innerText.includes('知识图谱'))",
      );
      assert.equal(await browser.evaluate('window.graphRequests'), 0);
      await browser.evaluate('document.activeElement.blur()');
      for (let step = 0; step < 24; step += 1) {
        if (
          await browser.evaluate(
            'document.activeElement.innerText.includes("知识图谱") && document.activeElement.getAttribute("href")?.endsWith("/graph")',
          )
        )
          break;
        await browser.pressKey('Tab');
      }
      await browser.evaluate(
        "[...document.querySelectorAll('a')].find(link=>link.innerText.includes('知识图谱')).focus()",
      );
      assert.equal(
        await browser.evaluate(
          "getComputedStyle(document.activeElement).outlineStyle !== 'none'",
        ),
        true,
      );
      await browser.pressKey('Enter');
      await browser.waitFor(
        'graph route page',
        "document.querySelector('.graph-page') && document.body.innerText.includes('认知理解')",
      );

      assert.equal(await browser.evaluate('window.graphRequests'), 1);
      await browser.navigate(origin + '/?gate=no-ai#/');
      await browser.waitFor(
        'review link hidden without capability',
        '!document.querySelector(\'a[href="#/review"]\')',
      );
      await browser.evaluate("location.hash='#/review'");
      await browser.waitFor(
        'review AI guidance card',
        "document.body.innerText.includes('连接 AI 后可用')",
      );

      await browser.navigate(origin + '/?gate=unauthorized#/books/book-a');
      await browser.waitFor(
        'outbound authorization explanation',
        "document.body.innerText.includes('本书已禁止原文外发')",
      );
      assert.equal(
        await browser.evaluate(
          "[...document.querySelectorAll('a')].some(link=>link.innerText.includes('知识图谱'))",
        ),
        false,
      );

      await browser.navigate(
        origin + '/?gate=reflective-missing#/books/book-a',
      );
      await browser.waitFor(
        'reflective structure generation action',
        "[...document.querySelectorAll('button')].some(button=>button.innerText.includes('生成全书结构'))",
      );
      assert.equal(
        await browser.evaluate(
          "[...document.querySelectorAll('a')].some(link=>link.innerText.includes('知识图谱'))",
        ),
        false,
      );
      await browser.evaluate("location.hash='#/books/book-a/graph'");
      await browser.waitFor(
        'reflective structure route gate',
        "document.body.innerText.includes('请先生成全书结构')",
      );

      await browser.navigate(
        origin + '/?gate=reflective-partial#/books/book-a',
      );
      await browser.waitFor(
        'partial reflective entry',
        'document.querySelector(\'a[href$="/graph"]\')',
      );
      await browser.evaluate(
        'document.querySelector(\'a[href$="/graph"]\').click()',
      );
      await browser.waitFor(
        'partial reflective placeholders',
        "document.body.innerText.includes('未备课 · 第二章') && document.body.innerText.includes('待文字识别 · 第三章') && document.documentElement.scrollWidth <= innerWidth",
      );
      await browser.navigate(
        origin + '/?gate=reflective-prepared#/books/book-a',
      );
      await browser.waitFor(
        'reflective graph entry after structure generation',
        "[...document.querySelectorAll('a')].some(link=>link.innerText.includes('知识图谱'))",
      );
      await browser.evaluate("location.hash='#/books/book-a/graph'");
      await browser.waitFor(
        'reflective graph page',
        "document.body.innerText.includes('阅读体悟') && document.body.innerText.includes('知识图谱')",
      );
      assert.equal(
        await browser.evaluate("document.body.innerText.includes('掌握度')"),
        false,
      );

      assert.equal(await browser.evaluate('window.graphRequests'), 1);
      await browser.evaluate("location.hash='#/review'");
      await browser.setOffline(true);
      await browser.waitFor(
        'offline review route explanation',
        "document.body.innerText.includes('离线时无法加载复习队列')",
      );
      await browser.setOffline(false);
      assert(
        await browser.evaluate(
          'document.documentElement.scrollWidth <= innerWidth',
        ),
      );
      browser.assertZeroErrors('P3 entries ' + width + 'x' + height);
      console.info(
        '[P3 entries] ' +
          width +
          'x' +
          height +
          ' browser and keyboard gates passed',
      );
    }
  },
  createManualClock('2026-12-16T12:00:00Z'),
);
