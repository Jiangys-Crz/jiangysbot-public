const emptyNames = {private:'昵称未获取', group:'群名未获取', member:'群内昵称未获取'}

function usableName(value, id) {
  const text = String(value || '').trim()
  return text && text !== String(id) && !['未知','未知用户','未记录'].includes(text) ? text : ''
}

export class QQDirectory {
  constructor() { this.replace({}) }

  replace({private: users = [], group: groups = [], members = []}) {
    this.users = new Map(users.map(row => [String(row.id),row]))
    this.groups = new Map(groups.map(row => [String(row.id),row]))
    this.members = new Map()
    for (const row of members) {
      const id = String(row.id)
      if (!this.members.has(id)) this.members.set(id,new Map())
      this.members.get(id).set(String(row.groupId),row)
    }
  }

  name(type, id, groupId = '', fallback = '') {
    const key = String(id)
    const row = type === 'group' ? this.groups.get(key) :
      type === 'member' ? this.members.get(key)?.get(String(groupId)) : this.users.get(key)
    const official = usableName(row?.officialName ?? (row?.alias ? '' : row?.name), key)
    const alias = usableName(row?.alias, key)
    if (official && alias && official !== alias) return official + '（补录名：' + alias + '）'
    return official || (alias && alias + '（补录）') || usableName(fallback,key) || emptyNames[type]
  }

  label(type, id, groupId = '', fallback = '') {
    return this.name(type, id, groupId, fallback) + ' · ' + String(id)
  }

  memberNames(id) {
    return [...(this.members.get(String(id))?.keys() || [])].map(groupId =>
      this.label('group',groupId) + '：' + this.name('member',id,groupId))
  }

  memoryLabel(file) {
    const match = /^(private|group)-([0-9a-f]+)(?:-([0-9a-f]+))?\.json$/i.exec(file)
    if (!match) return ''
    const [,type,id,member] = match
    const conversation = this.label(type, id)
    return type === 'group' && member ? conversation + ' / ' + this.label('member',member,id) : conversation
  }
}
