/*
 * The fake responsive-web's lazy chunk for follow lists (Following, Followers, FollowersYouKnow), as x.com splits
 * its Network route: the GraphQL query descriptors and the endpoint factory (`fetchFollowing`, `fetchFollowers`,
 * `fetchFollowersYouKnow`). test/fake-x-feed.ts serves chunk 9011 as bundle.Network.
 */
//@chunk 9011
(self.webpackChunk_twitter_responsive_web = self.webpackChunk_twitter_responsive_web || []).push([
  [9011],
  {
    709901(e){e.exports={queryId:"Fk7FollowingQ21",operationName:"Following",operationType:"query",metadata:{featureSwitches:["rweb_video_screen_enabled","responsive_web_graphql_timeline_navigation_enabled"],fieldToggles:[]}}},
    709902(e){e.exports={queryId:"Fk7FollowersQ22",operationName:"Followers",operationType:"query",metadata:{featureSwitches:["rweb_video_screen_enabled","responsive_web_graphql_timeline_navigation_enabled"],fieldToggles:[]}}},
    709903(e){e.exports={queryId:"Fk7FlwrsYouKnw23",operationName:"FollowersYouKnow",operationType:"query",metadata:{featureSwitches:["rweb_video_screen_enabled","responsive_web_graphql_timeline_navigation_enabled"],fieldToggles:[]}}},
    429900(e,_,t){"use strict";var a=t(709901),i=t(709902),o=t(709903),r=t(768276);let u=e=>e?.user?.result&&"User"===e.user.result.__typename?e.user.result.timeline?.timeline||r.yB:r.yB,s=({apiClient:e})=>({fetchFollowing:({userId:t,count:n=20,cursor:i,includePromotedContent:o=!1})=>e.graphQL(a,{userId:t,count:n,cursor:i,includePromotedContent:o}).then(u),fetchFollowers:({userId:t,count:n=20,cursor:a,includePromotedContent:o=!1})=>e.graphQL(i,{userId:t,count:n,cursor:a,includePromotedContent:o}).then(u),fetchFollowersYouKnow:({userId:t,count:n=20,cursor:a,includePromotedContent:i=!1})=>e.graphQL(o,{userId:t,count:n,cursor:a,includePromotedContent:i}).then(u)});t.dn(s),t.d(_,["A",0,s])},
    839900(e,t,s){s.r(t),s.d(t,{NetworkScreen:()=>v,default:()=>v});var a=s(429900);let v=e=>null},
  },
]);
