// Explicit test-only subprocess; production main has no fixture/env switch.
import {runProvider} from '../main.mjs';
import {NeteaseProvider} from '../provider.mjs';
import {ProviderFault} from '../transport.mjs';
let fmBatch=0;
const t={
  cookie:'SYNTHETIC_TEST_ONLY',reset(){},setCookie(c){this.cookie=c;},restore(){},
  credential(){return {version:1,providerId:'netease',payload:JSON.stringify({cookie:this.cookie})};},
  async call(name,q={}){
    const song=(id,extra={})=>({id,name:`Fixture song${Number(id)===1?'':` ${id}`}`,ar:[{id:6452,name:'Fixture artist'}],al:{id:34501,name:'Fixture album'},dt:120000,...extra});
    let b;
    switch(name){
      case 'login_status':b={data:{code:200,account:{id:123},profile:{nickname:'Synthetic'}}};break;
      case 'login_qr_key':b={data:{code:200,unikey:'synthetic-key'}};break;
      case 'login_qr_create':b={data:{qrimg:'data:image/png;base64,iVBORw0KGgo='}};break;
      case 'login_qr_check':b={code:803,cookie:this.cookie};break;
      case 'search_suggest_pc':
        b={data:{result:[{keyword:`${q.keyword} live`},{keyword:`${q.keyword} ost`}]}};break;
      case 'cloudsearch':
        if(q.keywords==='rate-limit')throw new ProviderFault('rate_limited',true,1000);
        if(q.keywords==='verify-risk')throw new ProviderFault('verification_required',true);
        if(q.type===100){
          b={result:{artistCount:1,artists:[{id:6452,name:'Fixture artist',picUrl:'https://p1.music.126.net/artist-6452.jpg'}]}};
        }else if(q.type===10){
          b={result:{albumCount:1,albums:[{id:34501,name:'Fixture album',artists:[{id:6452,name:'Fixture artist'}],publishTime:1704067200000,size:8,picUrl:'https://p1.music.126.net/album-34501.jpg'}]}};
        }else{
          b={result:{songCount:1,songs:[song(1)]}};
        }
        break;
      case 'artist_detail':
        b={data:{artist:{id:Number(q.id)||6452,name:'Fixture artist',avatar:'https://p1.music.126.net/artist-6452.jpg',briefDesc:'Artist summary'}}};break;
      case 'artist_desc':
        b={briefDesc:'Artist summary',introduction:[{ti:'Career',txt:'Fixture biography'}]};break;
      case 'artist_songs':
        b={songs:[song(1),song(2)],total:2,more:false};break;
      case 'artist_album':
        b={hotAlbums:[{id:34501,name:'Fixture album',artists:[{id:6452,name:'Fixture artist'}],publishTime:1704067200000,size:8,picUrl:'https://p1.music.126.net/album-34501.jpg'}],artist:{albumSize:1},more:false};break;
      case 'album':
        b={album:{id:Number(q.id)||34501,name:'Fixture album',artists:[{id:6452,name:'Fixture artist'}],publishTime:1704067200000,size:2,description:'Album notes',picUrl:'https://p1.music.126.net/album-34501.jpg'},songs:[song(1),song(2,{privilege:{st:-200}})]};break;
      case 'top_song':
        b={data:[song(101),song(102)]};break;
      case 'recommend_songs':
        b={data:{dailyDate:'2026-12-28',dailySongs:[song(201),song(202)]}};break;
      case 'personalized':
        b={result:[{id:9001,name:'Fixture daily list',copywriter:'Editor note',picUrl:'https://p1.music.126.net/pl-9001.jpg',trackCount:12,playCount:42000}]};break;
      case 'personal_fm':
        fmBatch+=1;
        b={data:[song(300+fmBatch*2-1),song(300+fmBatch*2)]};break;
      case 'song_detail':b={songs:q.ids.split(',').map(id=>song(id))};break;
      case 'likelist':b={ids:[1]};break;
      case 'playlist_detail':b={playlist:{id:q.id,name:'Fixture playlist',creator:{userId:String(q.id)==='9001'?456:123},specialType:String(q.id)==='2'?5:0,trackCount:1,trackIds:[{id:1}]}};break;
      case 'playlist_detail_dynamic':b={subscribed:false};break;
      case 'user_playlist':b={more:false,playlist:[{id:2,name:'Fixture playlist',creator:{userId:123},specialType:5,trackCount:1}]};break;
      case 'search':b={result:{playlistCount:1,playlists:[{id:2,name:'Fixture playlist',creator:{userId:456},trackCount:1}]}};break;
      case 'lyric_new':b={lrc:{lyric:'[00:01.00]Fixture lyric'}};break;
      case 'song_url_v1':b={data:[{id:Number(q.id)||1,url:'https://m801.music.126.net/FIXTURE.mp3',type:'mp3',br:320000,time:120000,expi:1200,fee:0}]};break;
      case 'logout':b={};break;
      default:throw new Error('unexpected fixture module');
    }
    return {body:{code:200,...b},cookie:[]};
  },
};
await runProvider(new NeteaseProvider(t));
