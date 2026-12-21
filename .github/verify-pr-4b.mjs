import assert from 'node:assert/strict';
import { mkdir, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const toolPath = process.env.VARTA_BROWSER_TOOLS || '/workspace/scratch/site-audit/node_modules';
const { chromium } = require(toolPath + '/playwright');
const axe = await readFile(toolPath + '/axe-core/axe.min.js', 'utf8');
const out = process.env.VARTA_SCREENSHOTS || '/workspace/scratch/varta-pr4b-review/screenshots';
const base = process.env.VARTA_BROWSER_URL || 'http://127.0.0.1:8791';
await mkdir(out, { recursive: true });
const browser = await chromium.launch({
  ...(process.env.VARTA_CHROMIUM ? { executablePath: process.env.VARTA_CHROMIUM } : {}),
  args: ['--no-sandbox'],
});
const revision = 'a'.repeat(8) + '-aaaa-aaaa-aaaa-' + 'a'.repeat(12);
const live = 'b'.repeat(40);
const ids = ['Abcdefgh001','Abcdefgh002','Abcdefgh003','Abcdefgh004','Abcdefgh005'];
const fixture = [{
  id:'varta-stories', title:'VARTA stories', description:'Three episodes across two seasons.',
  genre:'Documentary', year:2026, published:true, episodes:[
    { video:ids[0], title:'The first story', season:2, number:1, rating:'U' },
    { video:ids[1], title:'The second story', season:2, number:4 },
    { video:ids[2], title:'The third story', season:5, number:1 },
  ],
}];
async function capture(page, errors, width, name) {
  await page.evaluate(() => document.fonts.ready);
  const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);
  assert.equal(scrollWidth, width, name + ' horizontal overflow');
  await page.evaluate(axe);
  const violations = await page.evaluate(() => window.axe.run({runOnly:{type:'tag',values:['wcag2a','wcag2aa','wcag21a','wcag21aa']}}));
  assert.deepEqual(violations.violations.map(x=>({id:x.id,nodes:x.nodes.map(n=>n.target)})), [], name);
  assert.deepEqual(errors, [], name);
  await page.screenshot({path:out+'/'+name+'-'+width+'.png',fullPage:name!=='playlist-review'});
  console.log('RESPONSIVE_CHECK',name,width);
}
try {
  for (const width of [320,768,1440]) {
    const context = await browser.newContext({viewport:{width,height:900},reducedMotion:'reduce'});
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    let current = {revision,base:live,live,config:{mode:'auto'},catalogue:{series:structuredClone(fixture),titles:[],upcoming:[]},
      approved:false,job:null,staged:[],archived:[],removals:[]};
    let missingKey = false;
    await page.route('**/api/uploads', route => route.fulfill({json:{channels:[{
      id:'UCwUs6lYQBYzfP1yheQXip4A', videos:ids.map((id,i)=>({id,title:'Fixture video '+i,embeddable:true})), playlists:[],
    }]}}));
    await page.route('**/api/admin/session', route => route.fulfill({json:{ready:true,signedIn:true,
      role:'owner',adminToolsReady:true,publishingReady:true}}));
    await page.route('**/api/admin/drafts', route => route.fulfill({json:current}));
    await page.route('**/api/admin/analytics?*', route => route.fulfill({json:{period:{
      from:'2026-12-14',through:'2026-12-20',zone:'IST'},summary:{views:0,watchSeconds:0,registered:0},top:[]}}));
    await page.route('**/api/admin/catalogue', route => {
      const body=route.request().postDataJSON();
      assert.equal(body.revision,current.revision);
      assert.deepEqual(body.content.series[0].episodes.map(e=>[e.video,e.season,e.number]),
        [[ids[0],5,4],[ids[1],5,1],[ids[2],2,1]]);
      current={...current,catalogue:{...current.catalogue,...body.content},revision:'c'+current.revision.slice(1)};
      return route.fulfill({json:current});
    });
    await page.route('**/api/admin/drafts/playlist-review', route => {
      const body=route.request().postDataJSON();
      assert.equal(body.revision,current.revision);
      assert.equal(body.series,'varta-stories');
      assert.equal(body.season,2);
      assert.equal(body.playlist,'PLVartaFixture01');
      if (missingKey) return route.fulfill({status:503,json:{error:'Playlist import needs the YOUTUBE_API_KEY Cloudflare secret. You can still edit series manually.'}});
      return route.fulfill({json:{
        token:'fixture-review', candidates:[
          {video:ids[3],title:'A playlist episode',otherSeries:false},
          {video:ids[4],title:'A shared playlist episode',otherSeries:true},
        ],
        alreadyInSeries:[{video:ids[1],title:'The second story'}],skipped:2,truncated:true,
      }});
    });
    await page.route('**/api/admin/drafts/playlist-import', route => {
      const body=route.request().postDataJSON();
      assert.deepEqual(body,{token:'fixture-review',selected:[ids[4]]});
      const series=structuredClone(current.catalogue.series);
      series[0].episodes.push({video:ids[4],title:'A shared playlist episode',season:2,number:2});
      current={...current,catalogue:{...current.catalogue,series},revision:'d'+current.revision.slice(1)};
      return route.fulfill({json:{...current,added:1}});
    });
    await page.goto(base+'/admin/',{waitUntil:'domcontentloaded'});
    const tab=page.getByRole('tab',{name:'Series',exact:true});
    await tab.focus();
    await tab.press('Enter');
    await page.getByRole('heading',{name:'Episodes (3)'}).waitFor();
    const moveSeason=page.getByRole('button',{name:'Move down for season 2',exact:true});
    if (width === 1440) {
      const seasons = page.locator('.ad-series-season');
      const handle = index => seasons.nth(index).locator('.ad-builder-handle').first();
      const dragData = await page.evaluateHandle(() => new DataTransfer());
      await handle(1).dispatchEvent('dragstart',{dataTransfer:dragData});
      await handle(0).dispatchEvent('dragover',{dataTransfer:dragData});
      await handle(0).dispatchEvent('drop',{dataTransfer:dragData});
      assert.equal(await seasons.nth(0).getByLabel('Video',{exact:true}).inputValue(),ids[2]);
    } else {
      await moveSeason.focus();
      await moveSeason.press('Enter');
      assert.equal(await page.getByRole('button',{name:'Move down for season 5',exact:true}).evaluate(el=>el===document.activeElement),true);
    }
    if (width === 1440) {
      const group = page.locator('.ad-series-season').filter({has:page.getByRole('heading',{name:'Season 5',exact:true})});
      const rows = group.locator('li.ad-episode');
      await rows.nth(1).locator('.ad-builder-handle').dragTo(rows.nth(0).locator('.ad-builder-handle'));
    } else {
      const moveEpisode=page.getByRole('button',{name:'Move up for season 5, episode 4'});
      await moveEpisode.focus();
      await moveEpisode.press('Enter');
    }
    await capture(page,errors,width,'series-builder');
    await page.getByRole('button',{name:'Save draft',exact:true}).click();
    await page.getByText('Series draft saved. Preview it from Publishing.').waitFor();
    const importButton=page.getByRole('button',{name:'Import YouTube playlist',exact:true});
    await importButton.focus();
    await importButton.press('Enter');
    const dialog=page.getByRole('dialog',{name:'Import a YouTube playlist'});
    await dialog.getByLabel('Playlist ID or link').fill('PLVartaFixture01');
    if (width===320) {
      missingKey=true;
      await dialog.getByRole('button',{name:'Review playlist',exact:true}).click();
      await dialog.getByText(/needs the YOUTUBE_API_KEY/).waitFor();
      missingKey=false;
    }
    await dialog.getByRole('button',{name:'Review playlist',exact:true}).click();
    await dialog.getByText(/first four playlist pages/).waitFor();
    await dialog.getByText('Already in another series',{exact:true}).waitFor();
    assert.equal(await dialog.getByRole('button',{name:'Add selected to draft'}).isEnabled(),false);
    await dialog.getByRole('checkbox',{name:/A shared playlist episode/}).check();
    await capture(page,errors,width,'playlist-review');
    await dialog.getByRole('button',{name:'Add selected to draft'}).click();
    await page.getByRole('heading',{name:'Episodes (4)'}).waitFor();
    assert.equal(await importButton.evaluate(el=>el===document.activeElement),true);
    const added = page.locator('.ad-series-season').filter({has:page.getByRole('heading',{name:'Season 2',exact:true})}).locator('li.ad-episode').last();
    assert.equal(await added.getByLabel('Video',{exact:true}).inputValue(),ids[4]);
    await added.getByLabel('Move to season').selectOption('5');
    await added.getByRole('button',{name:'Move episode',exact:true}).click();
    const moved = page.locator('.ad-series-season').filter({has:page.getByRole('heading',{name:'Season 5',exact:true})}).locator('li.ad-episode').last();
    assert.equal(await moved.getByLabel('Video',{exact:true}).inputValue(),ids[4]);
    await page.goto(base+'/privacy/',{waitUntil:'domcontentloaded'});
    await page.getByText(/For Owner playlist imports/).waitFor();
    await capture(page,errors,width,'privacy');
    await context.close();
  }
} finally { await browser.close(); }
