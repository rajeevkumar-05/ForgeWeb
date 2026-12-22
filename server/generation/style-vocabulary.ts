import {stylesheetClassNames} from './style-coverage.ts';

/**
 * The class and variable names shared by every file of a generated app. styles.css, the
 * React files and preview.html are written at the same time, so the names are agreed here
 * instead of being read from a finished stylesheet. Only names and purposes are fixed: the
 * stylesheet request designs all of them for the product. The rule after each purpose is
 * used only when the generated stylesheet leaves a class out.
 */
const GROUPS:Record<string,Array<[name:string,purpose:string,rule:string]>>={
 'App shell':[
  ['app-shell','outermost wrapper of the whole app','min-height:100vh;display:flex;flex-direction:column'],
  ['app-shell-sidebar','added to app-shell when navigation is a left sidebar; stacks on phones','flex-direction:row;flex-wrap:wrap'],
  ['app-header','top bar: brand, navigation, actions','display:flex;flex-wrap:wrap;align-items:center;gap:1rem;padding:.75rem 1.5rem;background:var(--color-surface);border-bottom:1px solid var(--color-border)'],
  ['app-sidebar','left sidebar, at least 220px wide on desktop so icon, text and buttons fit','flex:0 0 240px;padding:1.25rem;background:var(--color-surface);border-right:1px solid var(--color-border)'],
  ['app-brand','logo and product name','display:flex;align-items:center;gap:.6rem;font-weight:700'],
  ['app-brand-icon','small square logo','display:inline-grid;place-items:center;width:2rem;height:2rem;border-radius:var(--radius);background:var(--color-primary);color:var(--color-primary-text)'],
  ['app-nav','navigation list','display:flex;flex-wrap:wrap;gap:.4rem'],
  ['app-nav-item','one navigation button','border:0;background:transparent;color:inherit;font:inherit;padding:.5rem .8rem;border-radius:var(--radius);cursor:pointer'],
  ['active','added to the selected app-nav-item, tab or chip','background:var(--color-primary);color:var(--color-primary-text)'],
  ['app-header-actions','search and main buttons in the header','display:flex;flex-wrap:wrap;align-items:center;gap:.6rem;margin-left:auto'],
  ['app-main','main content area','flex:1 1 0;min-width:0;width:100%;max-width:1280px;margin:0 auto;padding:1.5rem'],
  ['app-footer','footer','flex-basis:100%;padding:1.25rem 1.5rem;color:var(--color-text-muted);border-top:1px solid var(--color-border)'],
 ],
 'Page layout':[
  ['page-header','title on the left, page-actions on the right','display:flex;flex-wrap:wrap;justify-content:space-between;align-items:flex-start;gap:1rem;margin-bottom:1.25rem'],
  ['page-title','page heading','margin:0;font-size:1.75rem;font-family:var(--font-heading)'],
  ['page-subtitle','text under the heading','margin:.3rem 0 0;color:var(--color-text-muted)'],
  ['page-actions','buttons beside the heading','display:flex;flex-wrap:wrap;gap:.6rem'],
  ['hero','large introduction block','padding:3rem 2rem;border-radius:var(--radius);background:var(--color-surface-alt)'],
  ['hero-title','large headline','margin:0 0 .75rem;font-size:2.5rem;line-height:1.1;font-family:var(--font-heading)'],
  ['hero-text','text under the headline','margin:0 0 1.25rem;font-size:1.1rem;color:var(--color-text-muted)'],
  ['section','vertical block of a page','margin:0 0 1.75rem'],
  ['section-title','heading of a section','margin:0 0 .75rem;font-size:1.2rem;font-family:var(--font-heading)'],
  ['stack','vertical list of blocks with even gaps','display:flex;flex-direction:column;gap:1rem'],
  ['row','horizontal group that wraps','display:flex;flex-wrap:wrap;align-items:center;gap:.75rem'],
  ['row-between','horizontal group with its ends pushed apart','display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:.75rem'],
  ['grid-2','two equal columns, one on phones','display:grid;gap:1rem;grid-template-columns:repeat(auto-fit,minmax(min(100%,320px),1fr))'],
  ['grid-3','three equal columns, fewer on small screens','display:grid;gap:1rem;grid-template-columns:repeat(auto-fit,minmax(min(100%,240px),1fr))'],
  ['grid-4','four equal columns, fewer on small screens','display:grid;gap:1rem;grid-template-columns:repeat(auto-fit,minmax(min(100%,190px),1fr))'],
  ['grid-main-aside','wide main column with a narrow one beside it; stacks on phones','display:grid;gap:1.25rem;grid-template-columns:repeat(auto-fit,minmax(min(100%,300px),1fr))'],
 ],
 'Cards and content':[
  ['card','surface with border, radius and padding','background:var(--color-surface);border:1px solid var(--color-border);border-radius:var(--radius);padding:1.25rem;box-shadow:var(--shadow)'],
  ['card-accent','added to card for one highlighted card','border-color:var(--color-primary)'],
  ['card-header','title row of a card','display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:.75rem;margin-bottom:.9rem'],
  ['card-title','heading of a card','margin:0;font-size:1.05rem'],
  ['card-subtitle','small text under a card heading','margin:.2rem 0 0;font-size:.875rem;color:var(--color-text-muted)'],
  ['card-body','content of a card','display:block'],
  ['card-footer','last row of a card','display:flex;flex-wrap:wrap;gap:.6rem;margin-top:1rem'],
  ['media','cover image of a card or section','display:block;width:100%;height:200px;object-fit:cover;border-radius:var(--radius)'],
  ['avatar','round picture or initials','display:inline-grid;place-items:center;width:2.25rem;height:2.25rem;border-radius:50%;background:var(--color-surface-alt);font-weight:600'],
  ['metric-value','large number','font-size:1.9rem;font-weight:700;line-height:1.2'],
  ['metric-label','name of a number','font-size:.85rem;color:var(--color-text-muted)'],
  ['metric-note','small text under a number','font-size:.8rem;color:var(--color-text-muted)'],
  ['price','price or amount','font-weight:700;color:var(--color-primary)'],
  ['list','vertical list without bullets','list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:.6rem'],
  ['list-item','one row of a list','display:flex;align-items:center;justify-content:space-between;gap:.75rem;padding:.75rem;border:1px solid var(--color-border);border-radius:var(--radius)'],
  ['timeline','dated list of events','list-style:none;margin:0;padding:0 0 0 1rem;border-left:2px solid var(--color-border)'],
  ['timeline-item','one event','padding:.5rem 0'],
  ['progress','track of a progress bar','height:.5rem;border-radius:99px;background:var(--color-surface-alt);overflow:hidden'],
  ['progress-bar','filled part; its width is an inline style','height:100%;background:var(--color-primary)'],
  ['text-muted','secondary text','color:var(--color-text-muted)'],
 ],
 'Buttons and badges':[
  ['btn','every button and button-like link','display:inline-flex;align-items:center;justify-content:center;gap:.4rem;padding:.55rem 1rem;border:1px solid var(--color-border);border-radius:var(--radius);background:var(--color-surface);color:var(--color-text);font:inherit;font-weight:600;cursor:pointer'],
  ['btn-primary','main action','background:var(--color-primary);border-color:var(--color-primary);color:var(--color-primary-text)'],
  ['btn-secondary','second action','background:var(--color-surface-alt)'],
  ['btn-ghost','quiet action without a border','background:transparent;border-color:transparent'],
  ['btn-danger','deleting action','background:var(--color-danger);border-color:var(--color-danger);color:#fff'],
  ['btn-sm','small button','padding:.3rem .65rem;font-size:.85rem'],
  ['btn-icon','square button with only an icon','padding:.4rem;min-width:2.2rem'],
  ['tabs','row of tabs','display:flex;flex-wrap:wrap;gap:.4rem;margin-bottom:1rem'],
  ['tab','one tab','border:1px solid var(--color-border);background:transparent;color:inherit;font:inherit;padding:.45rem .9rem;border-radius:var(--radius);cursor:pointer'],
  ['chip','small filter button','border:1px solid var(--color-border);background:transparent;color:inherit;font:inherit;font-size:.85rem;padding:.3rem .75rem;border-radius:99px;cursor:pointer'],
  ['badge','status, priority or category label; always with one badge tone','display:inline-block;padding:.15rem .6rem;border-radius:99px;font-size:.78rem;font-weight:600;border:1px solid currentColor'],
  ['badge-neutral','tone: not started, low, default','color:var(--color-text-muted)'],
  ['badge-info','tone: in progress, medium','color:var(--color-primary)'],
  ['badge-success','tone: done, active, available','color:var(--color-success)'],
  ['badge-warning','tone: waiting, high','color:var(--color-warning)'],
  ['badge-danger','tone: urgent, overdue, cancelled','color:var(--color-danger)'],
 ],
 'Forms':[
  ['form','vertical form','display:flex;flex-direction:column;gap:1rem'],
  ['form-grid','form fields in two columns, one on phones','display:grid;gap:1rem;grid-template-columns:repeat(auto-fit,minmax(min(100%,220px),1fr))'],
  ['form-group','label, control and message of one field','display:flex;flex-direction:column;gap:.35rem'],
  ['form-label','label text','font-size:.875rem;font-weight:600'],
  ['form-control','every text input, select and textarea','width:100%;box-sizing:border-box;padding:.55rem .75rem;border:1px solid var(--color-border);border-radius:var(--radius);background:var(--color-surface);color:var(--color-text);font:inherit'],
  ['form-check','checkbox or radio with its label','display:flex;align-items:center;gap:.5rem'],
  ['form-hint','help text of a field','font-size:.8rem;color:var(--color-text-muted)'],
  ['form-error','error text of a field','font-size:.82rem;color:var(--color-danger)'],
  ['form-actions','buttons at the end of a form','display:flex;flex-wrap:wrap;justify-content:flex-end;gap:.6rem'],
  ['toolbar','search and filters above a list','display:flex;flex-wrap:wrap;align-items:flex-end;gap:.75rem;margin-bottom:1rem'],
  ['search-box','search field in a toolbar or header','flex:1 1 220px'],
 ],
 'Tables':[
  ['table-container','scrolls a wide table sideways','overflow-x:auto;border:1px solid var(--color-border);border-radius:var(--radius)'],
  ['table','the table element; also style its th and td','width:100%;border-collapse:collapse;text-align:left'],
  ['cell-title','main text of a table cell','font-weight:600'],
  ['cell-note','second line of a table cell','font-size:.82rem;color:var(--color-text-muted)'],
  ['cell-actions','buttons in a table row','display:flex;gap:.4rem'],
 ],
 'Dialogs and messages':[
  ['overlay','full-screen backdrop of a modal or drawer','position:fixed;inset:0;z-index:50;display:flex;align-items:center;justify-content:center;padding:1rem;background:rgba(15,23,42,.55)'],
  ['modal','centred dialog inside overlay; scrolls when it is taller than the screen','width:min(560px,100%);max-height:90vh;overflow:auto;background:var(--color-surface);color:var(--color-text);border-radius:var(--radius);padding:1.5rem;box-shadow:var(--shadow)'],
  ['drawer','side panel on the right inside overlay','position:fixed;top:0;right:0;bottom:0;width:min(520px,100%);overflow:auto;background:var(--color-surface);color:var(--color-text);padding:1.5rem;box-shadow:var(--shadow)'],
  ['modal-header','title row of a modal or drawer','display:flex;justify-content:space-between;align-items:center;gap:1rem;margin-bottom:1rem'],
  ['modal-title','title of a modal or drawer','margin:0;font-size:1.2rem'],
  ['modal-body','content of a modal or drawer','display:block'],
  ['modal-footer','button row of a modal or drawer','display:flex;flex-wrap:wrap;justify-content:flex-end;gap:.6rem;margin-top:1.25rem'],
  ['alert','message block; always with one alert tone','padding:.75rem 1rem;border:1px solid currentColor;border-radius:var(--radius);margin-bottom:1rem'],
  ['alert-info','tone: information','color:var(--color-primary)'],
  ['alert-success','tone: success','color:var(--color-success)'],
  ['alert-danger','tone: failure','color:var(--color-danger)'],
  ['toast','short message in a corner of the screen','position:fixed;right:1.25rem;bottom:1.25rem;z-index:60;padding:.75rem 1.1rem;border-radius:var(--radius);background:var(--color-text);color:var(--color-surface)'],
  ['empty-state','shown when a list has no records','padding:2.5rem 1rem;text-align:center;border:1px dashed var(--color-border);border-radius:var(--radius)'],
  ['empty-title','heading of an empty state','margin:0 0 .3rem;font-weight:700'],
  ['empty-text','text of an empty state','margin:0 0 1rem;color:var(--color-text-muted)'],
  ['spinner','loading indicator','display:inline-block;width:1.5rem;height:1.5rem;border:3px solid var(--color-border);border-top-color:var(--color-primary);border-radius:50%;animation:forgeweb-spin 1s linear infinite'],
  ['sr-only','visible only to screen readers','position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap'],
 ],
};
const VARIABLES:Record<string,string>={
 '--color-bg':'#f7f8fa','--color-surface':'#ffffff','--color-surface-alt':'#eef1f5','--color-text':'#1a2230','--color-text-muted':'#566176','--color-border':'#d8dde6',
 '--color-primary':'#2f5bd7','--color-primary-text':'#ffffff','--color-accent':'#0f8f7e','--color-success':'#1c7c4a','--color-warning':'#93590a','--color-danger':'#b3261e',
 '--radius':'10px','--shadow':'0 1px 3px rgba(15,23,42,.12)','--font-heading':'inherit','--font-body':'system-ui,sans-serif',
};
const CLASSES=Object.values(GROUPS).flat();
export const STYLE_CLASS_NAMES=CLASSES.map(([name])=>name);
export const STYLE_VARIABLE_NAMES=Object.keys(VARIABLES);
/** The names with their purposes, as sent to the model. */
export const styleVocabulary=():string=>Object.entries(GROUPS).map(([group,classes])=>`${group}: ${classes.map(([name,purpose])=>`${name} (${purpose})`).join('; ')}.`).join('\n');
/** A stylesheet with only the agreed names, for checking a file before styles.css exists. */
export const VOCABULARY_STYLESHEET=STYLE_CLASS_NAMES.map(name=>`.${name}{}`).join('');
export function missingStyleClasses(css:string):string[]{
 const defined=new Set(stylesheetClassNames(css));
 return STYLE_CLASS_NAMES.filter(name=>!defined.has(name));
}
/** Adds plain rules for agreed classes and variables the generated stylesheet left out. */
export function completeStylesheet(css:string):string{
 const missing=new Set(missingStyleClasses(css)),variables=STYLE_VARIABLE_NAMES.filter(name=>!new RegExp(`${name}\\s*:`).test(css));
 if(!missing.size&&!variables.length)return css;
 return [css.trimEnd(),'','/* Added by ForgeWeb: agreed names the generated stylesheet did not define. */',
  ...(variables.length?[`:root{${variables.map(name=>`${name}:${VARIABLES[name]}`).join(';')}}`]:[]),
  ...(missing.has('spinner')?['@keyframes forgeweb-spin{to{transform:rotate(360deg)}}']:[]),
  ...CLASSES.filter(([name])=>missing.has(name)).map(([name,,rule])=>`.${name}{${rule}}`),''].join('\n');
}
/** preview.html is written without CSS: it shows the app's own stylesheet in this element. */
export const PREVIEW_STYLE_SLOT='<style id="app-styles"></style>';
export function inlinePreviewStyles(html:string,css:string):string{
 const style=`<style id="app-styles">\n${css}\n</style>`,slot=/<style\b[^>]*\bid\s*=\s*["']?app-styles["']?[^>]*>[\s\S]*?<\/style>/i;
 return slot.test(html)?html.replace(slot,()=>style):html.replace(/<\/head>/i,()=>`${style}\n</head>`);
}
