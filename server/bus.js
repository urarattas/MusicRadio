'use strict';

/**
 * 进程内事件总线：library 广播「歌曲已就绪」，schedule 据此补排期。
 * 用总线而不是互相 require，避免模块循环依赖。
 */

const { EventEmitter } = require('node:events');

module.exports = new EventEmitter();
