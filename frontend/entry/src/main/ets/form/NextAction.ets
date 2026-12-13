@Entry
@Component
struct NextAction {
  @LocalStorageProp('heading') heading:string='校园行动箱'
  @LocalStorageProp('actionTitle') actionTitle:string='打开查看今日'
  @LocalStorageProp('timeLabel') timeLabel:string=''
  @LocalStorageProp('room') room:string=''
  @LocalStorageProp('itemId') itemId:string=''

  build() {
    Stack({alignContent:Alignment.BottomEnd}) {
      Image($r('app.media.campus')).width('37%').height('72%').objectFit(ImageFit.Contain)
      Column({space:7}) {
        Text(this.heading).fontColor($r('app.color.ink')).fontSize(14).fontWeight(FontWeight.Medium)
        Text(this.actionTitle).fontSize(21).fontWeight(FontWeight.Bold).fontColor($r('app.color.text'))
          .maxLines(2).textOverflow({overflow:TextOverflow.Ellipsis})
        Text(this.timeLabel).fontSize(14).fontColor($r('app.color.muted'))
        if(this.room) {
          Text(this.room).fontSize(13).fontColor($r('app.color.muted')).maxLines(1).textOverflow({overflow:TextOverflow.Ellipsis})
        }
      }.width('100%').padding({left:18,right:'36%',top:14,bottom:14}).alignItems(HorizontalAlign.Start)
    }.width('100%').height('100%').backgroundColor($r('app.color.ice'))
    .onClick(()=>{
      postCardAction(this,{action:'router',abilityName:'EntryAbility',params:{campusOpen:'today',campusItemId:this.itemId}})
    })
  }
}
