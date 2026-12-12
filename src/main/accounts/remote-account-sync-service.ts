import { feverItemToArticle, decodeHtml } from './remote-article-records'
import { syncGoogleReaderAccount } from './google-reader-account-sync'
import type { AccountRecord } from '../../shared/account'
import type { ArticleRecord, FeedRecord, GroupRecord } from '../../shared/library'
import { findGroupByName, normalizeGroupName } from '../../shared/group-name'
import type { DiscoveredRssFeed } from '../../shared/rss'
import { defaultGroupId } from '../database/migrations'
import { LibraryRepository } from '../database/library-repository'
import { AccountRepository, remoteDbId, remoteId } from './account-repository'
import {
  categoryRemoteId,
  feedRemoteId, FeverApi, type FeverFeedsGroups, type FeverItem,
  GoogleReaderApi, type GoogleReaderTag, STREAM_READ, STREAM_STARRED,
  type AccountFetch
} from './remote-account-api'
import { createCertificateAwareAccountFetch } from './account-http-fetch'

const FEVER_PAGE_SIZE = 50
const MAX_FEVER_PAGES = 1000

export class RemoteAccountSyncService {
  private readonly inflightSyncs = new Map<number, Promise<void>>()
  constructor(
    private readonly accounts:AccountRepository,
    private readonly library:LibraryRepository,
    private readonly fetcher?:AccountFetch
  ) {}

  async validCredentials(account:AccountRecord):Promise<boolean>{
    if(account.type==='local')return true
    if(account.type==='fever')return this.feverApi(account).validCredentials()
    const api=this.googleApi(account)
    const valid=await api.validCredentials()
    if(valid){
      try{
        const info=await api.getUserInfo()
        if(info.userName?.trim())this.accounts.update({id:account.id,name:info.userName.trim()})
      }catch{/* Android 同样不因 user-info 失败否定已通过的凭据 */}
    }
    return valid
  }

  async waitForInflightSync(accountId:number):Promise<void>{
    while(this.inflightSyncs.has(accountId)){
      try{
        await this.inflightSyncs.get(accountId)
      }catch{
        // 忽略前序同步异常，等待其彻底释放
      }
    }
  }

  async sync(accountId:number):Promise<void>{
    const existing = this.inflightSyncs.get(accountId)
    if (existing) return existing

    const run = (async () => {
      const account=this.requireRemote(accountId)
      if(account.type==='fever')await this.syncFever(account)
      else await syncGoogleReaderAccount({ account, api: this.googleApi(account), library: this.library, accounts: this.accounts, ensureDefaultGroup: () => this.ensureDefaultGroup(account.id) })
    })()

    this.inflightSyncs.set(accountId, run)
    try {
      await run
    } finally {
      this.inflightSyncs.delete(accountId)
    }
  }

  async subscribeRss(discovered:DiscoveredRssFeed,groupId?:string):Promise<string>{
    const account=this.accounts.current()
    if(account.type==='fever')throw new Error('Fever 账户不支持在客户端添加订阅')
    if(account.type==='local')throw new Error('Local 账户应使用本地订阅服务')
    const api=this.googleApi(account)
    const quick=await api.subscriptionQuickAdd(discovered.feedUrl)
    const remoteFeedId=quick.streamId?feedRemoteId(quick.streamId):''
    if(!remoteFeedId)throw new Error('服务器没有返回 feedId')
    const group=groupId
      ? this.library.listGroupsForAccount(account.id).find((item)=>item.id===groupId)
      : this.ensureDefaultGroup(account.id)
    await api.subscriptionEdit({
      feedId:remoteFeedId,
      destCategoryId:group?googleReaderCategoryId(account.id,group.id):undefined,
      title:discovered.title
    })
    const now=Date.now()
    const id=remoteDbId(account.id,remoteFeedId)
    this.library.upsertFeed({
      id,accountId:account.id,groupId:group?.id??this.ensureDefaultGroup(account.id).id,
      name:discovered.title,url:discovered.feedUrl,sourcePageUrl:discovered.siteUrl,
      sourceType:'rss',icon:discovered.iconUrl,isNotification:false,isFullContent:false,
      isBrowser:false,dynamicRendering:false,createdAt:now,updatedAt:now
    })
    return id
  }

  async addGroup(name:string,destFeedId?:string):Promise<GroupRecord>{
    const account=this.accounts.current()
    if(account.type==='local')throw new Error('Local 账户应使用本地分组服务')
    if(account.type==='fever')throw new Error('Fever 账户不支持在客户端新建分组')
    const normalized=normalizeGroupName(name)
    this.ensureDefaultGroup(account.id)
    const existing=findGroupByName(this.library.listGroupsForAccount(account.id),normalized)
    if(existing){
      if(destFeedId)await this.updateFeed(destFeedId,{groupId:existing.id})
      return existing
    }
    // 名称始终作为 label 文本处理；完整命名空间同时避开客户端合成默认组的 ID。
    const categoryStreamId=`user/-/label/${normalized}`
    await this.googleApi(account).subscriptionEdit({feedId:destFeedId?remoteId(destFeedId):undefined,destCategoryId:categoryStreamId})
    const group:GroupRecord={id:remoteDbId(account.id,categoryStreamId),accountId:account.id,name:normalized,sortOrder:this.library.listGroupsForAccount(account.id).length,isDefault:false}
    this.library.upsertGroup(group)
    return group
  }

  async renameGroup(groupId:string,name:string):Promise<GroupRecord>{
    const account=this.accounts.current()
    if(account.type==='local')throw new Error('Local 账户应使用本地分组服务')
    const normalized=normalizeGroupName(name)
    if(normalized.length>200)throw new Error('分组名称不能超过 200 个字符')
    const groups=this.library.listGroupsForAccount(account.id)
    const currentGroup=groups.find((group)=>group.id===groupId)
    if(!currentGroup)throw new Error('分组不存在')
    const existing=findGroupByName(groups.filter((group)=>group.id!==currentGroup.id),normalized)
    if(existing)throw new Error('分组名称已存在')
    if(account.type==='fever'&&!currentGroup.isDefault)throw new Error('Fever 账户不支持在客户端重命名分组')
    if(currentGroup.name===normalized)return currentGroup
    // The default group is a local fallback, not a server-side category.
    if(currentGroup.isDefault){
      const updated={...currentGroup,name:normalized}
      this.library.upsertGroup(updated)
      return updated
    }

    // 等待同账户旧 sync 完结，避免 mutation 前后请求交错
    await this.waitForInflightSync(account.id)

    const categoryId=googleReaderCategoryId(account.id,currentGroup.id)
    if(!categoryId)throw new Error('默认分组不允许重命名')
    await this.googleApi(account).renameTag(categoryId,normalized)

    // 若在 renameTag 往返期间有并发 sync 发起，等待其结束再执行本次权威 fresh sync
    await this.waitForInflightSync(account.id)

    // 触发全新 sync，不可复用 mutation 前开始的旧 sync
    try{
      await this.sync(account.id)
    }catch(error){
      const detail=error instanceof Error?error.message:String(error)
      throw new Error(`分组重命名远端已成功，但后续同步失败：${detail}`)
    }

    const updatedGroups=this.library.listGroupsForAccount(account.id)
    let canonical=findGroupByName(updatedGroups,normalized)??updatedGroups.find((g)=>g.name.toLowerCase()===normalized.toLowerCase())
    if(canonical){
      if(currentGroup.sortOrder!==canonical.sortOrder){
        canonical={...canonical,sortOrder:currentGroup.sortOrder}
        this.library.upsertGroup(canonical)
      }
      return canonical
    }

    // 当组内无订阅（空组）时，catalog 同步无法包含该组；通过 tag/list 获取服务端真实 label tag 证据
    let tagListResponse:{tags?:GoogleReaderTag[]}
    try{
      tagListResponse=await this.googleApi(account).getTagList()
    }catch{
      throw new Error('远端已响应成功但无法确认最新分组，请刷新')
    }

    const labelTags=(tagListResponse.tags??[]).filter(
      (tag): tag is GoogleReaderTag & { id: string } => typeof tag.id==='string' && /^user\/[^/]+\/label\/.+$/.test(tag.id)
    )
    const matchedTag=labelTags.find((tag)=>categoryRemoteId(tag.id).trim()===normalized)
      ??labelTags.find((tag)=>categoryRemoteId(tag.id).trim().toLowerCase()===normalized.toLowerCase())

    if(!matchedTag){
      throw new Error('远端已响应成功但无法确认最新分组，请刷新')
    }

    const canonicalCategoryId=categoryRemoteId(matchedTag.id).trim()
    const targetGroup:GroupRecord={
      id:remoteDbId(account.id,`user/-/label/${canonicalCategoryId}`),
      accountId:account.id,
      name:canonicalCategoryId,
      sortOrder:currentGroup.sortOrder,
      isDefault:false
    }
    this.library.upsertGroup(targetGroup)
    if(currentGroup.id!==targetGroup.id){
      this.library.deleteGroupForAccountIfNoStarred(account.id,currentGroup.id)
    }
    return targetGroup
  }

  async updateFeed(feedId:string,patch:{name?:string;url?:string;groupId?:string;isNotification?:boolean;isFullContent?:boolean;isBrowser?:boolean}):Promise<FeedRecord>{
    const account=this.accounts.current()
    const feed=this.library.getFeedByIdForAccount(account.id,feedId)
    if(!feed)throw new Error('来源不存在')
    if(account.type==='local')throw new Error('Local 账户应使用本地来源维护')
    if(patch.url!==undefined&&patch.url.trim()!==feed.url)throw new Error('远端账户不支持修改订阅 URL')
    if(account.type==='fever'){
      if((patch.name!==undefined&&patch.name.trim()!==feed.name)||(patch.groupId!==undefined&&patch.groupId!==feed.groupId))throw new Error('Fever 账户不支持在客户端重命名或移动订阅')
    }else{
      const api=this.googleApi(account)
      if(patch.name!==undefined&&patch.name.trim()!==feed.name)await api.subscriptionEdit({feedId:remoteId(feed.id),title:patch.name.trim()})
      if(patch.groupId!==undefined&&patch.groupId!==feed.groupId){
        const target=this.library.listGroupsForAccount(account.id).find((group)=>group.id===patch.groupId)
        if(!target)throw new Error('目标分组不存在')
        await api.subscriptionEdit({
          feedId:remoteId(feed.id),
          destCategoryId:googleReaderCategoryId(account.id,target.id),
          originCategoryId:googleReaderCategoryId(account.id,feed.groupId)
        })
      }
    }
    const next:FeedRecord={...feed,...patch,name:patch.name?.trim()||feed.name,url:feed.url,updatedAt:Date.now()}
    this.library.upsertFeed(next)
    return this.library.getFeedByIdForAccount(account.id,feedId)!
  }

  async deleteFeed(feedId:string):Promise<void>{
    const account=this.accounts.current()
    const feed=this.library.getFeedByIdForAccount(account.id,feedId)
    if(!feed)return
    if(account.type==='local')throw new Error('Local 账户应使用本地来源维护')
    if(account.type==='fever')throw new Error('Fever 账户不支持在客户端删除订阅')
    await this.googleApi(account).subscriptionEdit({action:'unsubscribe',feedId:remoteId(feed.id)})
    // Keep cached Article cascade inside LibraryRepository.deleteFeed()'s Sync capture.
    // Deleting them beforehand would make the capture miss Article GLOBAL_DELETE.
    this.library.deleteFeed(feed.id)
  }

  async markArticleUnread(articleId:string,unread:boolean):Promise<void>{
    const account=this.articleAccount(articleId)
    if(account.type==='local'){this.library.setArticleUnreadForAccount(account.id,articleId,unread);return}
    if(account.type==='fever')await this.feverApi(account).markItem(unread?'unread':'read',remoteId(articleId))
    else await this.googleApi(account).editTag([remoteId(articleId)],unread?undefined:STREAM_READ,unread?STREAM_READ:undefined)
    this.library.setArticleUnreadForAccount(account.id,articleId,unread)
  }

  async markArticleStarred(articleId:string,starred:boolean):Promise<void>{
    const account=this.articleAccount(articleId)
    if(account.type==='local'){this.library.setArticleStarredForAccount(account.id,articleId,starred);return}
    if(account.type==='fever')await this.feverApi(account).markItem(starred?'saved':'unsaved',remoteId(articleId))
    else await this.googleApi(account).editTag([remoteId(articleId)],starred?STREAM_STARRED:undefined,starred?undefined:STREAM_STARRED)
    this.library.setArticleStarredForAccount(account.id,articleId,starred)
  }

  /** 已读和收藏均以文章持久化归属为准，同号远端文章不能串用另一账户的凭据。 */
  private articleAccount(articleId:string):AccountRecord{
    const accountId=this.library.getArticleAccountId(articleId)
    if(accountId===null)throw new Error(`文章不存在：${articleId}`)
    const account=this.accounts.get(accountId)
    if(!account)throw new Error(`文章账户不存在：${accountId}`)
    return account
  }

  private async syncFever(account:AccountRecord):Promise<void>{
    const api=this.feverApi(account)
    const [groupsBody,feedsBody,faviconsBody]=await Promise.all([api.getGroups(),api.getFeeds(),api.getFavicons()])
    if(!Array.isArray(groupsBody.groups)||!Array.isArray(feedsBody.feeds)||!Array.isArray(faviconsBody.favicons)
      ||(groupsBody.feeds_groups!==undefined&&!Array.isArray(groupsBody.feeds_groups))
      ||(feedsBody.feeds_groups!==undefined&&!Array.isArray(feedsBody.feeds_groups)))throw new Error('Fever 目录响应缺少必要字段')
    const now=Date.now()
    const fetchedItems:FeverItem[]=[]
    let lastSeen=account.lastArticleId?remoteId(account.lastArticleId):''
    const seenCursors=new Set<string>(lastSeen?[lastSeen]:[])
    let pageCount=0
    while(true){
      const body=await api.getItemsSince(lastSeen)
      if(!Array.isArray(body.items))throw new Error('Fever items 列表缺失')
      if(body.items.length===0)break
      fetchedItems.push(...body.items)
      const next=body.items.at(-1)?.id
      if(body.items.length>=FEVER_PAGE_SIZE){
        if(!next||seenCursors.has(String(next))||++pageCount>=MAX_FEVER_PAGES)throw new Error('Fever 分页游标异常，已中止同步')
        lastSeen=String(next)
        seenCursors.add(lastSeen)
      }else{
        lastSeen=next??lastSeen
        break
      }
    }
    const [unreadBody,savedBody]=await Promise.all([api.getUnreadItems(),api.getSavedItems()])
    if(typeof unreadBody.unread_item_ids!=='string')throw new Error('Fever unread_item_ids 缺失或无效')
    if(typeof savedBody.saved_item_ids!=='string')throw new Error('Fever saved_item_ids 缺失或无效')
    const unread=new Set(splitIds(unreadBody.unread_item_ids))
    const saved=new Set(splitIds(savedBody.saved_item_ids))
    // 网络全部成功后才开启事务；目录、文章、状态和游标共同提交。
    this.library.transaction(()=>{
      const existingFeeds=new Map(this.library.listFeedsForAccount(account.id).map(feed=>[feed.id,feed]))
      const remoteGroups=groupsBody.groups!.filter(item=>item.id!==undefined).map((item):GroupRecord=>({
        id:remoteDbId(account.id,item.id!),accountId:account.id,name:item.title??'Untitled',sortOrder:0,isDefault:false
      }))
      const mapping=mergeFeverGroupMapping(groupsBody.feeds_groups,feedsBody.feeds_groups)
      const icons=new Map(faviconsBody.favicons!.map(item=>[item.id,item.data]))
      let fallbackDefaultGroup:GroupRecord|null=null
      const remoteFeeds=feedsBody.feeds!.filter(item=>item.id!==undefined&&item.url).map((item):FeedRecord=>{
        const groupRemoteId=mapping.get(String(item.id))
        const groupId=groupRemoteId?remoteDbId(account.id,groupRemoteId):(fallbackDefaultGroup??=this.ensureDefaultGroup(account.id)).id
        const feedId=remoteDbId(account.id,item.id!)
        const existing=existingFeeds.get(feedId)
        const icon=item.favicon_id===undefined?undefined:icons.get(item.favicon_id)
        return {
          id:feedId,accountId:account.id,groupId,
          name:decodeHtml(item.title??'')||'Untitled',url:item.url!,sourcePageUrl:item.site_url??null,
          sourceType:'rss',icon:icon??existing?.icon??null,
          isNotification:existing?.isNotification??false,isFullContent:existing?.isFullContent??false,
          isBrowser:existing?.isBrowser??false,dynamicRendering:existing?.dynamicRendering??false,createdAt:existing?.createdAt??now,updatedAt:now
        }
      })
      if(fallbackDefaultGroup&&!remoteGroups.some(group=>group.id===fallbackDefaultGroup!.id))remoteGroups.push(fallbackDefaultGroup)
      for(const group of remoteGroups)this.library.upsertGroup(group)
      for(const feed of remoteFeeds)this.library.upsertFeed(feed)
      for(const item of fetchedItems){
        const article=feverItemToArticle(item,account.id,now)
        if(article)this.library.upsertArticle(article)
      }
      const latestLocalStates=this.library.listArticleStateForAccount(account.id)
      const toBeUnread:string[]=[],toBeRead:string[]=[],toBeStarred:string[]=[],toBeUnstarred:string[]=[]
      for(const state of latestLocalStates){
        const id=remoteId(state.id)
        if(unread.has(id)&&!state.isUnread)toBeUnread.push(state.id)
        if(!unread.has(id)&&state.isUnread)toBeRead.push(state.id)
        if(saved.has(id)&&!state.isStarred)toBeStarred.push(state.id)
        if(!saved.has(id)&&state.isStarred)toBeUnstarred.push(state.id)
      }
      this.library.setArticleUnreadBatchForAccount(account.id,toBeUnread,true)
      this.library.setArticleUnreadBatchForAccount(account.id,toBeRead,false)
      this.library.setArticleStarredBatchForAccount(account.id,toBeStarred,true)
      this.library.setArticleStarredBatchForAccount(account.id,toBeUnstarred,false)
      const groupIds=new Set(remoteGroups.map(group=>group.id))
      for(const group of this.library.listGroupsForAccount(account.id))if(!groupIds.has(group.id))this.library.deleteGroupForAccountIfNoStarred(account.id,group.id)
      const feedIds=new Set(remoteFeeds.map(feed=>feed.id))
      for(const feed of this.library.listFeedsForAccount(account.id))if(!feedIds.has(feed.id))this.library.deleteFeedForAccountIfNoStarred(account.id,feed.id)
      this.accounts.updateSyncMetadata(account.id,Date.now(),lastSeen?remoteDbId(account.id,lastSeen):null)
    })
  }

  private ensureDefaultGroup(accountId:number):GroupRecord{
    const existing=this.library.listGroupsForAccount(accountId).find((group)=>group.isDefault)
    if(existing)return existing
    const group:GroupRecord={id:defaultGroupId(accountId),accountId,name:'Default',sortOrder:0,isDefault:true}
    this.library.upsertGroup(group);return group
  }
  private requireRemote(id:number):AccountRecord{const account=this.accounts.get(id);if(!account)throw new Error('账户不存在');if(account.type==='local')throw new Error('Local 账户不使用远端同步');return account}
  private accountFetch(account:AccountRecord):AccountFetch{return this.fetcher??createCertificateAwareAccountFetch(this.accounts.clientCertificate(account.id))}
  private googleApi(account:AccountRecord):GoogleReaderApi{return new GoogleReaderApi(required(account.serverUrl,'服务器地址'),required(account.username,'用户名'),required(this.accounts.password(account.id),'密码'),this.accountFetch(account))}
  private feverApi(account:AccountRecord):FeverApi{return new FeverApi(required(account.serverUrl,'服务器地址'),required(account.username,'用户名'),required(this.accounts.password(account.id),'密码'),this.accountFetch(account))}
}

function mergeFeverGroupMapping(...groups:Array<FeverFeedsGroups[]|undefined>):Map<string,string>{
  const map=new Map<string,string>();for(const list of groups)for(const relation of list??[]){if(relation.group_id===undefined)continue;for(const feedId of splitIds(relation.feed_ids??''))map.set(feedId,String(relation.group_id))}return map
}
function googleReaderCategoryId(accountId:number,groupId:string):string|undefined{
  if(groupId===defaultGroupId(accountId))return undefined
  const categoryId=remoteId(groupId)
  return categoryId.startsWith('user/')?categoryId:`user/-/label/${categoryId}`
}
function splitIds(value:string):string[]{return value.split(',').map((item)=>item.trim()).filter(Boolean)}
function required(value:string|null,label:string):string{if(!value)throw new Error(`${label}不能为空`);return value}
