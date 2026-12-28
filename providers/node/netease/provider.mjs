import { RequestScheduler } from '../shared/scheduler.mjs';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { qrKey, qrImage, qrState } from './qr.ts';
import { Transport, ProviderFault, fail } from './transport.mjs';
import { writeContext, pendingWrite, verifiedWrite } from '../shared/write.mjs';
const constants=JSON.parse(readFileSync(new URL('../../../contracts/protocol-v2.constants.json',import.meta.url)));
export const capabilities={...constants.capabilities.netease};
export const methods=Object.keys(constants.methods).filter(m=>constants.methods[m].providers.includes('netease')&&m!=='auth.credential.refresh');
export const version='0.1.0';
function id(value) {
  if(typeof value==='number'&&!Number.isSafeInteger(value)) fail('upstream_schema_changed');
  const s=String(value);if(!/^[1-9][0-9]{0,19}$/.test(s))fail('upstream_schema_changed');return s;
}
function optionalId(value) {
  if(value===undefined||value===null||value===0||value==='0'||value==='')return null;
  return id(value);
}
function str(v,max=4096) {if(typeof v!=='string'||[...v].length>max)fail('upstream_schema_changed');return v;}
function int(v,max=Number.MAX_SAFE_INTEGER) {if(!Number.isSafeInteger(v)||v<0||v>max)fail('upstream_schema_changed');return v;}
function clampText(v,max) {
  const s=typeof v==='string'?v.replace(/\0/g,'').trim():'';
  return [...s].slice(0,max).join('');
}
function publishDate(ms) {
  if(typeof ms!=='number'||!Number.isFinite(ms)||ms<=0)return '';
  const d=new Date(ms+8*3600*1000);
  return Number.isNaN(d.getTime())?'':d.toISOString().slice(0,10);
}
function isSystemPlaylist(entry) {
  return entry?.specialType!==undefined&&entry?.specialType!==null&&entry.specialType!==0;
}
function ok(response, context='') {
  const b=response?.body;if(!b||typeof b!=='object')fail('upstream_schema_changed');
  const code=b.code??b.data?.code;
  if(code===301||code===401||code===20004)fail('credential_invalid');
  if(code===429||code===405||code===-462) {
    const raw=b.retryAfterMs??b.data?.retryAfterMs;
    const retryAfterMs=Number.isSafeInteger(raw)&&raw>0&&raw<=86400000?raw:undefined;
    throw new ProviderFault('rate_limited',true,retryAfterMs);
  }
  if(code===8821||Boolean(b.verifyId||b.verifyUrl||b.data?.verifyId||b.data?.verifyUrl)||(code===-460&&context!=='playback'))fail('verification_required');
  if(context==='playback'&&code===-460)fail('media_unavailable');
  if(context==='playlist'&&code===403)fail('entitlement_denied');
  if(['playlist','artist','album'].includes(context)&&code===404)fail('media_unavailable');
  if(code!==200)fail('upstream_schema_changed');return b;
}
function imageUrl(value) {
  if(!value)return null;
  let u;
  try {u=new URL(str(value,4096));}catch{return null;}
  if(!['http:','https:'].includes(u.protocol)||!u.hostname.endsWith('.music.126.net'))return null;
  u.protocol='https:';return u.href;
}
function artistRefs(list) {
  if(!Array.isArray(list))return [];
  const out=[];
  for(const a of list) {
    if(!a||typeof a!=='object')continue;
    const name=typeof a.name==='string'?a.name.replace(/[\r\n\0]/g,' ').trim():'';
    if(!name)continue;
    out.push({id:optionalId(a.id)??'0',name:[...name].slice(0,256).join('')});
    if(out.length>=32)break;
  }
  return out;
}
export function song(s, fallbackAlbum=null) {
  if(!s||typeof s!=='object')fail('upstream_schema_changed');
  const songId=id(s.id);
  if(s.name===null)return {ref:{kind:'song',songId},title:'歌曲不可用',artist:'未知艺人',creatorKind:'artist',album:'',durationMs:int(s.dt??s.duration??0,86400000),coverUrl:null,availability:'deleted'};
  const rawArtists=s.ar??s.artists,rawAlbum=s.al??s.album??fallbackAlbum;
  if(!Array.isArray(rawArtists)||!rawAlbum||typeof rawAlbum!=='object')fail('upstream_schema_changed');
  const refs=artistRefs(rawArtists);
  const artist=refs.map(a=>a.name).join(' / ')||'未知艺人';
  const albumName=str(rawAlbum.name??fallbackAlbum?.name??'',512);
  const albumId=optionalId(rawAlbum.id??fallbackAlbum?.id);
  const st=s.privilege?.st??s.st;
  const unavailable=Boolean(s.noCopyrightRcmd)||(typeof st==='number'&&st<0);
  return {
    ref:{kind:'song',songId},
    title:str(s.name,512),
    artist,
    creatorKind:'artist',
    album:albumName,
    durationMs:int(s.dt??s.duration,86400000),
    coverUrl:imageUrl(rawAlbum.picUrl??rawAlbum.blurPicUrl??fallbackAlbum?.picUrl),
    availability:unavailable?'unavailable':'unknown',
    ...(refs.length?{artists:refs}:{}),
    ...(albumId?{albumId}:{}),
  };
}
function artistSummary(a, description='') {
  if(!a||typeof a!=='object')fail('upstream_schema_changed');
  const artistId=id(a.id);
  const name=str(a.name,512).replace(/[\r\n\0]/g,' ').trim();
  if(!name)fail('upstream_schema_changed');
  return {
    id:artistId,
    name,
    avatarUrl:imageUrl(a.avatar??a.cover??a.picUrl??a.img1v1Url),
    description:clampText(description,16384),
  };
}
function albumSummary(a) {
  if(!a||typeof a!=='object')fail('upstream_schema_changed');
  const albumId=id(a.id);
  const title=str(a.name,512).replace(/[\r\n\0]/g,' ').trim();
  if(!title)fail('upstream_schema_changed');
  const refs=artistRefs(Array.isArray(a.artists)&&a.artists.length?a.artists:a.artist?[a.artist]:[]);
  const artist=refs.map(x=>x.name).join(' / ');
  const trackCount=a.size===undefined||a.size===null?null:int(a.size,100000);
  return {
    id:albumId,
    title,
    artist,
    artists:refs,
    publishDate:publishDate(a.publishTime),
    description:clampText(a.description??a.briefDesc??'',16384),
    coverUrl:imageUrl(a.picUrl??a.blurPicUrl),
    trackCount,
  };
}
function recommendedPlaylist(p) {
  if(!p||typeof p!=='object')fail('upstream_schema_changed');
  const rawPlay=p.playCount??0;
  const playCount=typeof rawPlay==='number'&&Number.isFinite(rawPlay)&&rawPlay>=0
    ?Math.min(Math.floor(rawPlay),Number.MAX_SAFE_INTEGER)
    :int(rawPlay,Number.MAX_SAFE_INTEGER);
  return {
    id:id(p.id),
    title:str(p.name,512),
    description:clampText(p.copywriter??p.description??'',4096),
    coverUrl:imageUrl(p.picUrl??p.coverImgUrl),
    itemCount:int(p.trackCount??0,10000000),
    playCount,
  };
}
function container(p,account) {
  const owner=id(p.creator?.userId??p.userId);
  const ownership=owner===account&&p.subscribed!==true?'created':'collected';
  return {
    id:id(p.id),
    kind:'playlist',
    ownership,
    ownerId:owner,
    title:str(p.name,512),
    description:str(p.description??'',4096),
    coverUrl:imageUrl(p.coverImgUrl??p.picUrl),
    itemCount:int(p.trackCount??0,10000000),
    allowedActions:[],
    ...(isSystemPlaylist(p)?{system:true}:{}),
  };
}
function canonicalParams(method,p={}) {
  const paged=['search.songs','search.artists','search.albums','search.playlists','artist.songs','artist.albums','recommend.playlists','library.containers','library.likes','library.tracks'].includes(method);
  const norm=paged?{page:1,pageSize:20,...p}:{...p};
  return Object.keys(norm).sort().map(k=>[k,norm[k]]);
}
export class NeteaseProvider {
  constructor(transport=new Transport()) {this.transport=transport;this.account=null;this.session=null;this.blocked=null;this.epoch=0;this.inflight=new Map();this.pendingCreate=null;this.scheduler = new RequestScheduler();}
  async accountInfo() {
    const b=ok(await this.transport.call('login_status'));const d=b.data??b;
    if(!d.account||!d.profile)fail('credential_invalid');
    return {id:id(d.account.id??d.profile.userId),displayName:str(d.profile.nickname,512)};
  }
  async handle(method,p) {
    if(!methods.includes(method))fail('unsupported_capability');
    if(method==='system.handshake')return {protocolVersion:2,provider:{id:'netease',name:'netease-provider',version},maxLineBytes:1048576,capabilities,implementedMethods:methods};
    if(method==='system.ping')return {alive:true};
    // Serialize network operations and coalesce identical in-flight reads. The
    // host shares this process between desktop/Remote. No background request loop.
    const readonly=constants.methods[method].semantics==='readOnly';
    if(method.startsWith('library.')&&!readonly)this.readRevision=(this.readRevision??0)+1;
    const key=readonly&&method!=='recommend.personalFm'?JSON.stringify([this.epoch,this.readRevision??0,method,canonicalParams(method,p)]):null;
    if(key&&this.inflight.has(key))return this.inflight.get(key);
    if(method==='auth.logout')this.epoch++;
    const epoch=this.epoch,account=this.account?.id;
    if(method==='library.verify'&&!this.account)fail('authentication_required');
    const job=this.scheduler.enqueue(method, readonly, ()=>method.startsWith('library.')&&constants.methods[method].semantics==='neverReplay'
      ?this.write(method,p,epoch,account):method==='library.verify'?this.write(p.method,p.params,epoch,account,true):this.dispatch(method,p));
    if(key){this.inflight.set(key,job);job.then(()=>this.inflight.delete(key),()=>this.inflight.delete(key));}
    return job;
  }
  async dispatch(method,p) {
    if(this.blocked&&method!=='auth.logout')throw this.blocked;
    try { return await this.perform(method,p); }
    catch(e) {if(e instanceof ProviderFault&&['verification_required','rate_limited'].includes(e.code))this.blocked=e;throw e;}
  }
  async perform(method,p) {
    if(method==='auth.qr.start') {
      if(this.account||this.session)fail('invalid_params');
      const key=qrKey(await this.transport.call('login_qr_key'));
      const sessionId=randomUUID(),expires=Date.now()+180000;
      const image=qrImage(await this.transport.call('login_qr_create',{key,qrimg:true}),sessionId,expires);
      this.session={key,id:sessionId,expires,last:0,result:null};return image;
    }
    if(method==='auth.qr.poll'||method==='auth.qr.cancel') {
      const s=this.session;if(!s||s.id!==p.sessionId)fail('invalid_params');
      if(method.endsWith('cancel')){this.session=null;return {sessionId:p.sessionId,state:'cancelled'};}
      if(Date.now()>=s.expires)return {sessionId:s.id,state:'expired'};
      if(s.result&&Date.now()-s.last<2000)return s.result;
      const response=await this.transport.call('login_qr_check',{key:s.key});
      const state=await qrState(response,s.id,async cookie=>{this.transport.setCookie(cookie);return this.accountInfo();});
      if(state.state==='authenticated') {this.epoch++;this.pendingCreate=null;this.account=state.account;state.credential=this.transport.credential();}
      s.result=state;s.last=Date.now();return state;
    }
    if(method==='auth.credential.restore') {if(this.account)fail('invalid_params');this.transport.restore(p.credential);this.account=await this.accountInfo();this.pendingCreate=null;this.epoch++;return {account:this.account};}
    if(method==='auth.logout') {
      const hadAccount=Boolean(this.account);
      let upstreamRevoked=false;
      if(hadAccount){try{await this.transport.call('logout');upstreamRevoked=true;}catch{}}
      this.scheduler.page = null;
      this.pendingCreate=null;
      this.transport.reset();this.account=null;this.session=null;this.blocked=null;this.epoch++;
      return {upstreamRevoked};
    }
    if(!this.account)fail('authentication_required');
    if(method==='auth.credential.check') {try{return {valid:true,account:await this.accountInfo()};}catch(e){if(e.code==='credential_invalid')return {valid:false};throw e;}}
    if(method==='library.container')return this.containerDetail(p.containerId);
    if(method==='library.likeIds')return [...await this.likedIds()];
    const {page=1,pageSize=20}=p,offset=(page-1)*pageSize;
    const pageResult=(items,total)=>({page,total,hasMore:total===null?items.length>pageSize:offset+pageSize<total,items:items.slice(0,pageSize)});
    if(method==='search.suggest') {
      const keyword=str(p.keyword,256).trim();if(!keyword)fail('invalid_params');
      const b=ok(await this.transport.call('search_suggest_pc',{keyword}));
      const r=(b.data&&typeof b.data==='object'&&'result' in b.data?b.data.result:b.data)??b.result;
      if(r!==undefined&&r!==null&&typeof r!=='object')fail('upstream_schema_changed');
      const raw=[];
      const extract=list=>{
        for(const item of list) {
          if(typeof item==='string')raw.push(item);
          else if(typeof item?.keyword==='string')raw.push(item.keyword);
          else if(typeof item?.name==='string')raw.push(item.name);
        }
      };
      if(Array.isArray(r)) extract(r);
      else if(Array.isArray(r?.suggestList)) extract(r.suggestList);
      else if(Array.isArray(r?.allMatch)) extract(r.allMatch);
      else if(r&&typeof r==='object') {
        for(const bucket of ['songs','artists','albums','playlists']) {
          if(Array.isArray(r[bucket]))extract(r[bucket]);
        }
      }
      const items=[],seen=new Set();
      for(const candidate of raw) {
        const cleaned=candidate.replace(/[\r\n\0]/g,' ').trim();
        if(!cleaned||[...cleaned].length>256||seen.has(cleaned))continue;
        seen.add(cleaned);items.push(cleaned);
        if(items.length>=20)break;
      }
      return {keyword:p.keyword,items};
    }
    if(method==='search.songs') {
      const b=ok(await this.transport.call('cloudsearch',{keywords:p.keyword,type:1,limit:pageSize,offset}));
      const r=b.result??{};if(typeof r!=='object'||!Array.isArray(r.songs??[]))fail('upstream_schema_changed');
      return pageResult((r.songs??[]).map(s=>song(s)),int(r.songCount??0));
    }
    if(method==='search.artists') {
      const b=ok(await this.transport.call('cloudsearch',{keywords:p.keyword,type:100,limit:pageSize,offset}));
      const r=b.result??{};if(typeof r!=='object'||!Array.isArray(r.artists??[]))fail('upstream_schema_changed');
      return pageResult((r.artists??[]).map(a=>artistSummary(a)),int(r.artistCount??0));
    }
    if(method==='search.albums') {
      const b=ok(await this.transport.call('cloudsearch',{keywords:p.keyword,type:10,limit:pageSize,offset}));
      const r=b.result??{};if(typeof r!=='object'||!Array.isArray(r.albums??[]))fail('upstream_schema_changed');
      return pageResult((r.albums??[]).map(albumSummary),int(r.albumCount??0));
    }
    if(method==='search.playlists') {
      const r=ok(await this.transport.call('search',{keywords:p.keyword,type:1000,limit:pageSize,offset})).result??{};
      if(typeof r!=='object'||!Array.isArray(r.playlists??[]))fail('upstream_schema_changed');
      return pageResult((r.playlists??[]).map(v=>container(v,this.account.id)),int(r.playlistCount??0));
    }
    if(method==='artist.detail') {
      const b=ok(await this.transport.call('artist_detail',{id:p.artistId}),'artist');
      const a=b.data?.artist;
      if(!a||typeof a!=='object')fail('media_unavailable');
      if(id(a.id)!==p.artistId)fail('upstream_schema_changed');
      let descBody=null;
      try {
        descBody=ok(await this.transport.call('artist_desc',{id:p.artistId}),'artist');
      } catch(e) {
        if(e instanceof ProviderFault&&['credential_invalid','rate_limited','verification_required','network_unavailable'].includes(e.code))throw e;
      }
      const parts=[];
      const brief=typeof descBody?.briefDesc==='string'&&descBody.briefDesc.trim()
        ?descBody.briefDesc.trim()
        :typeof a.briefDesc==='string'?a.briefDesc.trim():'';
      if(brief)parts.push(brief);
      if(Array.isArray(descBody?.introduction)) {
        for(const sec of descBody.introduction) {
          const ti=typeof sec?.ti==='string'?sec.ti.trim():'';
          const txt=typeof sec?.txt==='string'?sec.txt.trim():'';
          if(ti&&txt)parts.push(`${ti}\n${txt}`);
          else if(txt)parts.push(txt);
        }
      }
      return artistSummary(a,parts.join('\n\n'));
    }
    if(method==='artist.songs') {
      const b=ok(await this.transport.call('artist_songs',{id:p.artistId,order:'hot',limit:pageSize,offset}),'artist');
      if(!Array.isArray(b.songs))fail('upstream_schema_changed');
      const items=b.songs.map(s=>song(s));
      const total=b.total===undefined||b.total===null?null:int(b.total,10000000);
      const hasMore=typeof b.more==='boolean'?(b.more&&items.length>0):(total!==null?offset+pageSize<total:items.length>pageSize);
      return {page,total,hasMore,items:items.slice(0,pageSize)};
    }
    if(method==='artist.albums') {
      const b=ok(await this.transport.call('artist_album',{id:p.artistId,limit:pageSize,offset}),'artist');
      if(!Array.isArray(b.hotAlbums))fail('upstream_schema_changed');
      const items=b.hotAlbums.map(albumSummary);
      const total=b.artist?.albumSize===undefined||b.artist?.albumSize===null?null:int(b.artist.albumSize,10000000);
      const hasMore=typeof b.more==='boolean'?(b.more&&items.length>0):(total!==null?offset+pageSize<total:items.length>pageSize);
      return {page,total,hasMore,items:items.slice(0,pageSize)};
    }
    if(method==='album.detail') {
      const b=ok(await this.transport.call('album',{id:p.albumId}),'album');
      if(!b.album||typeof b.album!=='object')fail('media_unavailable');
      if(id(b.album.id)!==p.albumId||!Array.isArray(b.songs))fail('upstream_schema_changed');
      return {album:albumSummary(b.album),tracks:b.songs.slice(0,1000).map(s=>song(s,b.album))};
    }
    if(method==='discover.newSongs') {
      const b=ok(await this.transport.call('top_song',{type:0}));
      if(!Array.isArray(b.data))fail('upstream_schema_changed');
      const items=b.data.slice(0,100).map(s=>song(s));
      return {page:1,hasMore:false,total:items.length,items};
    }
    if(method==='recommend.songs') {
      const b=ok(await this.transport.call('recommend_songs',{}));
      const list=b.data?.dailySongs??b.recommend;
      if(!Array.isArray(list))fail('upstream_schema_changed');
      const items=list.slice(0,100).map(s=>song(s));
      const date=typeof b.data?.dailyDate==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(b.data.dailyDate)
        ?b.data.dailyDate
        :new Date(Date.now()+8*3600*1000).toISOString().slice(0,10);
      return {date,page:1,hasMore:false,total:items.length,items};
    }
    if(method==='recommend.playlists') {
      const reqLimit=Math.min(100,Math.max(30,offset+pageSize));
      const b=ok(await this.transport.call('personalized',{limit:reqLimit}));
      if(!Array.isArray(b.result))fail('upstream_schema_changed');
      const all=b.result.map(recommendedPlaylist);
      const items=all.slice(offset,offset+pageSize);
      const total=all.length<reqLimit||reqLimit===100?all.length:null;
      const hasMore=offset+pageSize<all.length&&offset+pageSize<100;
      return {page,total,hasMore,items};
    }
    if(method==='recommend.personalFm') {
      const b=ok(await this.transport.call('personal_fm',{}));
      if(!Array.isArray(b.data))fail('upstream_schema_changed');
      const items=b.data.slice(0,100).map(s=>song(s));
      return {page:1,hasMore:items.length>0,total:null,items};
    }
    if(method==='song.detail')return (await this.details([p.songId]))[0];
    if(method==='library.containers') {
      const list=[];let cursor=0;
      while(list.length<=offset+pageSize) {
        const b=ok(await this.transport.call('user_playlist',{uid:this.account.id,limit:100,offset:cursor}));
        if(!Array.isArray(b.playlist))fail('upstream_schema_changed');
        list.push(...b.playlist.map(v=>container(v,this.account.id)).filter(v=>v.ownership===(p.kind==='created'?'created':'collected')));
        cursor+=b.playlist.length;
        if(!b.more||b.playlist.length===0)return pageResult(list.slice(offset,offset+pageSize),list.length);
        if(cursor>10000)fail('upstream_schema_changed');
      }
      return pageResult(list.slice(offset,offset+pageSize+1),null);
    }
    if(method==='library.likes'||method==='library.tracks') {
      // Reuse only consecutive pages. Refreshes and playback fetch fresh metadata.
      const key = JSON.stringify([this.epoch, this.account.id, this.readRevision, method, p.containerId, pageSize]);
      const prior = this.scheduler.page;
      const now = Date.now();
      let raw;
      if (page > 1 && prior?.key === key && prior.next === page && now < prior.expires) {
        raw = prior.items;
      } else {
        this.scheduler.page = null;
        const playlist=method==='library.likes'?await this.likedPlaylist():ok(await this.transport.call('playlist_detail',{id:p.containerId}),'playlist').playlist;
        raw=playlist?.trackIds?.map(t=>t.id);
        if(!Array.isArray(raw))fail('upstream_schema_changed');
      }
      this.scheduler.page = page * pageSize < raw.length
        ? { key, items: raw, next: page + 1, expires: prior?.items === raw ? prior.expires : now + 15000 }
        : null;
      const ids=raw.slice(offset,offset+pageSize).map(id);
      return pageResult(ids.length?await this.details(ids):[],raw.length);
    }
    if(method==='lyrics.get') {
      const b=ok(await this.transport.call('lyric_new',{id:p.songId}));
      const clean=v=>typeof v==='string'&&v.trim()?str(v,200000):null;
      const wordTimed=clean(b.yrc?.lyric);
      return {
        songId:p.songId,
        original:clean(b.lrc?.lyric)??wordTimed,
        translation:clean(b.tlyric?.lyric)??clean(b.ytlrc?.lyric),
        romanization:clean(b.romalrc?.lyric)??clean(b.yromalrc?.lyric),
        ...(wordTimed?{wordTimed}:{}),
      };
    }
    if(method==='playback.resolve') {
      if(p.track.kind!=='song')fail('invalid_params');
      const level={auto:'lossless',flac:'lossless','320k':'exhigh','128k':'standard'}[p.preferredQuality];if(!level)fail('unsupported_capability');
      const b=ok(await this.transport.call('song_url_v1',{id:p.track.songId,level}),'playback');
      const r=b.data?.find(v=>id(v.id)===p.track.songId);if(!r)fail('upstream_schema_changed');
      if(r.freeTrialInfo&&r.freeTrialInfo!=='null')fail('preview_only');
      if(!r.url)fail(r.code===403||r.code===-110||r.fee===1||r.fee===4?'entitlement_denied':'media_unavailable');
      const codec=String(r.type).toLowerCase();if(!['flac','mp3'].includes(codec))fail('unsupported_media');
      const u=new URL(r.url);if(!['http:','https:'].includes(u.protocol)||!u.hostname.endsWith('.music.126.net')||u.username||u.password||u.port)fail('upstream_schema_changed');u.protocol='https:';
      const bitrate=int(r.br,10000000),durationMs=int(r.time??(await this.details([p.track.songId]))[0].durationMs,86400000);
      return {track:p.track,quality:codec==='flac'?'flac':bitrate>=256000?'320k':'128k',codec,bitrate,url:u.href,headers:{},expiresInSeconds:int(r.expi,86400),durationMs};
    }
    fail('unsupported_capability');
  }
  async accountPlaylists() {
    const out=[];let offset=0;
    for(let n=0;n<100;n++) {
      const b=ok(await this.transport.call('user_playlist',{uid:this.account.id,limit:100,offset}));
      if(!Array.isArray(b.playlist)||typeof b.more!=='boolean')fail('upstream_schema_changed');
      for(const x of b.playlist) {
        // A change in owner metadata must not look like a confirmed deletion.
        id(x.id);
        out.push(x);
      }
      if(!b.more)return out;
      if(!b.playlist.length||n===99)fail('upstream_schema_changed');
      offset+=b.playlist.length;
    }
    fail('upstream_schema_changed');
  }
  async likedPlaylist() {
    // likelist is an unordered membership set. Display the account's special
    // liked playlist in trackIds order, just like the playlist-detail screen.
    let offset=0;
    for(let n=0;n<100;n++) {
      const b=ok(await this.transport.call('user_playlist',{uid:this.account.id,limit:100,offset}));
      if(!Array.isArray(b.playlist)||typeof b.more!=='boolean')fail('upstream_schema_changed');
      const liked=b.playlist.find(p=>p.specialType===5&&id(p.creator?.userId??p.userId)===this.account.id&&p.subscribed!==true);
      if(liked)return this.playlist(id(liked.id));
      if(!b.more||b.playlist.length===0)break;
      offset+=b.playlist.length;
    }
    fail('upstream_schema_changed');
  }
  async playlist(containerId) {
    const b=ok(await this.transport.call('playlist_detail',{id:containerId}),'playlist');
    const p=b.playlist;
    if(!p||id(p.id)!==containerId||!Array.isArray(p.trackIds)||int(p.trackCount,100000)!==p.trackIds.length)fail('upstream_schema_changed');
    return p;
  }
  async containerDetail(containerId) {
    const p=await this.playlist(containerId),result=container(p,this.account.id);
    // Owner from fresh detail, and inclusion in the confirmed account's own
    // playlist listing. Subscription alone grants no content permission.
    if(result.ownerId===this.account.id&&p.subscribed!==true&&(p.userId===undefined||id(p.userId)===this.account.id)) {
      let offset=0;
      for(let n=0;n<100;n++) {
        const b=ok(await this.transport.call('user_playlist',{uid:this.account.id,limit:100,offset}));
        if(!Array.isArray(b.playlist)||typeof b.more!=='boolean')fail('upstream_schema_changed');
        const found=b.playlist.find(x=>id(x.id)===containerId);
        if(found) {
          if(id(found.creator?.userId)!==this.account.id||found.subscribed===true)fail('entitlement_denied');
          if(found.userId!==undefined&&id(found.userId)!==this.account.id)fail('entitlement_denied');
          const sys=isSystemPlaylist(p)||isSystemPlaylist(found);
          if(sys)result.system=true;
          result.allowedActions=p.specialType!==0||found.specialType!==0?['playlist.addTracks','playlist.removeTracks']:['playlist.addTracks','playlist.removeTracks','playlist.delete'];
          break;
        }
        if(!b.more)break;
        if(!b.playlist.length||n===99)fail('upstream_schema_changed');offset+=b.playlist.length;
      }
    }
    if(result.ownerId!==this.account.id) {
      result.allowedActions=['playlist.subscribe','playlist.unsubscribe'];
      result.subscribed=await this.subscriptionState(containerId);
    }
    return result;
  }
  async likedIds() {
    const ids=ok(await this.transport.call('likelist',{uid:this.account.id})).ids;
    if(!Array.isArray(ids)||ids.length>100000)fail('upstream_schema_changed');return new Set(ids.map(id));
  }
  async subscriptionState(containerId) {
    const b=ok(await this.transport.call('playlist_detail_dynamic',{id:containerId}));
    if(typeof b.subscribed!=='boolean'||b.id!==undefined&&id(b.id)!==containerId)fail('upstream_schema_changed');
    return b.subscribed;
  }
  async write(method,p,epoch,account,verifyOnly=false) {
    this.scheduler.page = null;
    const ctx=writeContext(this,epoch,account,fail);ctx.check();
    if(this.blocked)throw this.blocked;
    if((await this.accountInfo()).id!==account)fail('credential_invalid');ctx.check();
    if(method==='library.createPlaylist') {
      const name=str(p.name,100).trim();
      if(!name||/[\r\n\0]/.test(name))fail('invalid_params');
      const matchesCreated=(x,createdId)=>id(x.id)===createdId&&x.name===name&&x.specialType===0
        &&optionalId(x.creator?.userId)===account&&x.subscribed!==true
        &&(x.userId===undefined||optionalId(x.userId)===account);
      if(verifyOnly) {
        const own=await this.accountPlaylists();ctx.check();
        const pending=this.pendingCreate&&this.pendingCreate.epoch===epoch&&this.pendingCreate.account===account&&this.pendingCreate.name===name?this.pendingCreate:null;
        // A concurrent client can create a playlist of the same name.
        const found=pending?.createdId&&own.some(x=>matchesCreated(x,pending.createdId));
        if(found) {this.pendingCreate=null;return verifiedWrite();}
        return pendingWrite();
      }
      const before=await this.accountPlaylists();ctx.check();
      const beforeIds=new Set(before.map(x=>id(x.id)));
      this.pendingCreate={epoch,account,name,createdId:null};
      try {
        const body=ok(await this.transport.call('playlist_create',{name,privacy:'0',type:'NORMAL'},ctx.beforeSend));
        ctx.check();
        const createdId=optionalId(body.id??body.playlist?.id);
        if(!createdId||beforeIds.has(createdId)||(body.playlist?.id!=null&&id(body.playlist.id)!==createdId))return pendingWrite();
        this.pendingCreate.createdId=createdId;
        const after=await this.accountPlaylists();ctx.check();
        const matched=after.some(x=>matchesCreated(x,createdId));
        if(matched) {this.pendingCreate=null;return verifiedWrite();}
        return pendingWrite();
      } catch(e) {
        if(ctx.sent)return pendingWrite();
        throw e;
      }
    }
    if(method==='library.deletePlaylist') {
      const containerId=id(p.containerId);
      if(verifyOnly) {
        const own=await this.accountPlaylists();ctx.check();
        return own.some(x=>id(x.id)===containerId)?pendingWrite():verifiedWrite();
      }
      const detail=await this.containerDetail(containerId);ctx.check();
      if(detail.system===true||detail.ownership!=='created'||detail.ownerId!==account||!detail.allowedActions.includes('playlist.delete')) {
        fail('entitlement_denied');
      }
      try {
        ok(await this.transport.call('playlist_delete',{id:containerId},ctx.beforeSend));
        ctx.check();
        const after=await this.accountPlaylists();ctx.check();
        return after.some(x=>id(x.id)===containerId)?pendingWrite():verifiedWrite();
      } catch(e) {
        if(ctx.sent)return pendingWrite();
        throw e;
      }
    }
    let target,read,send;
    if(method==='library.setLiked') {
      target=p.liked;read=async()=> (await this.likedIds()).has(p.songId)===target;
      send=()=>this.transport.call('like',{id:p.songId,like:String(target)},ctx.beforeSend);
    } else if(method==='library.setSubscribed') {
      await this.containerDetail(p.containerId);ctx.check();
      target=p.subscribed;
      read=async()=> (await this.subscriptionState(p.containerId))===target;
      send=()=>this.transport.call('playlist_subscribe',{id:p.containerId,t:target?1:2},ctx.beforeSend);
    } else {
      if(!Array.isArray(p.items)||p.items.length<1||p.items.length>100||p.items.some(x=>x.kind!=='song'))fail('invalid_params');
      const detail=await this.containerDetail(p.containerId);ctx.check();
      const action=method==='library.addItems'?'playlist.addTracks':'playlist.removeTracks';
      if(!detail.allowedActions.includes(action))fail('entitlement_denied');
      const ids=[...new Set(p.items.map(x=>id(x.songId)))];target=method==='library.addItems';
      read=async()=> {const set=new Set((await this.playlist(p.containerId)).trackIds.map(x=>id(x.id)));return ids.every(x=>set.has(x)===target);};
      send=()=>this.transport.call('playlist_tracks',{pid:p.containerId,op:target?'add':'del',tracks:ids.join(',')},ctx.beforeSend);
    }
    if(await read()){ctx.check();return verifiedWrite();}ctx.check();
    if(verifyOnly)return pendingWrite();
    // Error after beforeSend may mean the platform applied it. Readback is one
    // bounded attempt, never a retry of the write (including code 512).
    try {ok(await send());ctx.check();const matches=await read();ctx.check();return matches?verifiedWrite():pendingWrite();}
    catch(e){if(ctx.sent)return pendingWrite();throw e;}
  }
  async details(ids) {
    const b=ok(await this.transport.call('song_detail',{ids:ids.join(',')}));if(!Array.isArray(b.songs))fail('upstream_schema_changed');
    const mapped=new Map(b.songs.map(s=>[id(s.id),song(s)]));
    return ids.map(key=>mapped.get(key)??{ref:{kind:'song',songId:key},title:'歌曲不可用',artist:'未知艺人',creatorKind:'artist',album:'',durationMs:0,coverUrl:null,availability:'unavailable'});
  }
}
