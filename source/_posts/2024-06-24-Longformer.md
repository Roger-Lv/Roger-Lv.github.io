---
title: Longformer
date: 2024-06-24
updated:
tags: [Longformer]
categories: Longformer
keywords:
description:
top_img: /img/default_top_img.jpg
comments:
cover: /img/cover/transformer.png
toc:
toc_number:
toc_style_simple:
copyright:
copyright_author:
copyright_author_href:
copyright_url:
copyright_info:
mathjax:
katex:
aplayer:
highlight_shrink:
aside:
abcjs:

---

## 0.参考文献

[![img](https://pic1.zhimg.com/v2-2110085937d1d3417ae495c5fe47a63a_ipico.jpg)飞桨PaddlePaddle-源于产业实践的开源深度学习平台www.paddlepaddle.org.cn/?fr=paddleEdu_zhihu](https://link.zhihu.com/?target=https%3A//www.paddlepaddle.org.cn/%3Ffr%3DpaddleEdu_zhihu)

[飞桨一站式深度学习在线百科github.com/PaddlePaddle/awesome-DeepLearning/?fr=paddleEdu_zhihu](https://link.zhihu.com/?target=https%3A//github.com/PaddlePaddle/awesome-DeepLearning/%3Ffr%3DpaddleEdu_zhihu)

[Longformer: The Long-Document Transformerarxiv.org/pdf/2004.05150.pdf](https://link.zhihu.com/?target=https%3A//arxiv.org/pdf/2004.05150.pdf)

[https://github.com/PaddlePaddle/PaddleNLPgithub.com/PaddlePaddle/PaddleNLP](https://link.zhihu.com/?target=https%3A//github.com/PaddlePaddle/PaddleNLP)

## 1. Longformer的由来

目前基于Transformer的预训练模型在各项NLP任务纷纷取得更好的效果，这些成功的部分原因在于Self-Attention机制，它运行模型能够快速便捷地从整个文本序列中捕获重要信息。然而传统的Self-Attention机制的时空复杂度与文本的序列长度呈**平方**的关系，这在很大程度上限制了模型的输入不能太长，因此需要将过长的文档进行截断传入模型进行处理，例如[BERT](https://zhida.zhihu.com/search?content_id=178200645&content_type=Article&match_order=1&q=BERT&zhida_source=entity)中能够接受的最大序列长度为512。

基于这些考虑，Longformer被提出来拓展模型在长序列建模的能力，它提出了一种时空复杂度同文本序列长度呈**线性**关系的Self-Attention，用以保证模型使用更低的时空复杂度建模长文档。

这里需要注意的是Longformer是Transformer的Encoder端。

## 2. Longformer提出的Self-Attention

Longformer对长文档建模主要的改进是提出了新的Self-Attention模式，如**图1**所示，下面我们来详细讨论一下。

![img](https://pic4.zhimg.com/v2-2cb9b4e8a15f3728d689d9dc27ff5eb9_1440w.jpg)

图1 经典的Self-Attention和Longformer提出的Self-Attention

**图1**展示了经典的Self-Attention和Longformer提出的Self-Attention，其中**图1a**是经典的Self-Attention，它是一种"全看型"的Self-Attention，即每个token都要和序列中的其他所有token进行交互，因此它的时空复杂度均是 。右边的三种模式是Longformer提出来的Self-Attention模式，分别是[Sliding Window Attention](https://zhida.zhihu.com/search?content_id=178200645&content_type=Article&match_order=1&q=Sliding+Window+Attention&zhida_source=entity)（滑窗机制）、[Dilated Sliding Window](https://zhida.zhihu.com/search?content_id=178200645&content_type=Article&match_order=1&q=Dilated+Sliding+Window&zhida_source=entity)（空洞滑窗机制）和Global+Sliding Window（融合全局信息的滑窗机制）。

### 2.1 Sliding Window Attention

如**图1b**所示，对于某个token，经典的Self-Attention能够看到并融合所有其他的token，但Sliding window attention设定了一个窗口 ，它规定序列中的每个token只能看到 个token，其左右两侧能看到 个token，因此它的时间复杂度是 。

你不需要担心这种设定无法建立整个序列的语义信息，因为transformer模型结构本身是层层叠加的结构，模型高层相比底层具有更宽广的感受野，自然能够能够看到更多的信息，因此它有能力去建模融合全部序列信息的全局表示，就行CNN那样。一个拥有$m$层的transformer，它在最上层的感受野尺寸为 。

通过这种设定Longformer能够在建模质量和效率之间进行一个比较好的折中。

### 2.2 Dilated Sliding Window

在对一个token进行Self-Attention操作时，普通的Sliding Window Attention只能考虑到长度为 的上下文，在不增加计算符合的情况下，Longformer提出了Dilated Sliding Window，如**图1c**所示。在进行Self-Attention的两个相邻token之间会存在大小为$d$的间隙，这样序列中的每个token的感受野范围可扩展到 。在第$m$层，感受野的范围将是 。

作者在文中提到，在进行Multi-Head Self-Attention时，在某些Head上不设置Dilated Sliding Window以让模型聚焦在局部上下文，在某些Head上设置Dilated Sliding Window以让模型聚焦在更长的上下文序列，这样能够提高模型表现。

### 2.3 Global Attention

以上两种Attention机制还不能完全适应task-specific的任务，因此Global+Sliding Window的Attention机制被提出来，如**图1d**所示。它设定某些位置的token能够看见全部的token，同时其他的所有token也能看见这些位置的token，相当于是将这些位置的token"暴露"在最外面。

这些位置的确定和**具体的任务**有关。例如对于分类任务，这个带有全局视角的token是"CLS"；对于QA任务，这些带有全局视角的token是Question对应的这些token。

那么这种融合全局信息的滑窗Attention具体如何实现呢，我们先来回顾一下经典的Self-Attention，公式如下： 即将原始的输入分别映射到了 三个空间后进行Attention计算，Global+Sliding Window这里涉及到两种Attention，Longformer中分别将这两种Attention映射到了两个独立的空间，即使用 来计算Sliding Window Attention，使用 来计算Global Attention。

## 3. Longformer Attention的实现

上述提出的Attention机制在当前的深度学习框架中尚未实现，比如PyTorch/Tensorflow，因此Longformer作者实现了三种方式并进行了对比，如**图2**所示。

![img](https://picx.zhimg.com/v2-4978cfa799b5b07183e383394d5f1d15_1440w.jpg)

图2 Longformer Attention的不同实现方式

其中Full Self-Attention是经典的自注意力实现；Longformer-loop是一种PyTorch实现，它能够有效节省内存使用并且支持Dilated Sliding Window, 但这种实现方式太慢，因此只能用于测试阶段。Longformer-chunks不支持Dilated Sliding Window，被用于预训练/微调阶段。Longformer-cuda是作者使用TVM实现的CUDA内核方法。可以看到，Longformer能够取得比较好的时空复杂度。